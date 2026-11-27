import type sql from 'mssql';
import {PlaceReadError,validateSourceScope} from '../places/placeRepository';
import {hashJson,uuid,type Release} from '../releases/manifest';
import {assertReleaseReviewContext,buildLegacyLinkReview,validateLegacyLinkQuery} from './legacyLinkReview';
import {buildPlaceChangePreview,validatePlaceChangeQuery} from './placeChangePreview';
import {buildFieldDecisionPreview,validateFieldDecisions} from './placeFieldDecisions';
import {assertRelationGraph,resolveRelationSuccessors,type RelationEdge} from './placeRelationGraph';

type Plan=ReturnType<typeof buildPlaceChangePreview>;
type Decisions=ReturnType<typeof validateFieldDecisions>;
export type HistoryEntry={
    revision:number;
    operation:Plan['operation'];
    fromPlaceIds:string[];
    toPlaceIds:string[];
    relations:RelationEdge[];
    occupancy:Plan['occupancy'];
    decisions:Decisions;
};
type SavedEntry=HistoryEntry & {createdAt:string;actor:string;requestId:string;requestSha256:string};
const MAX_HISTORY=100;

function fields(input:unknown,allowed:string[]):Record<string,unknown> {
    if (!input || typeof input!=='object' || Array.isArray(input) ||
        Object.keys(input).some(key=>!allowed.includes(key))) {
        throw new PlaceReadError(400,'INVALID_HISTORY_REQUEST','Unsupported Place review fields.');
    }
    return input as Record<string,unknown>;
}

function digest(input:unknown):string {
    if (typeof input!=='string'||!/^[a-f0-9]{64}$/i.test(input)) {
        throw new PlaceReadError(400,'INVALID_HISTORY_HASH','A SHA-256 digest is required.');
    }
    return input.toLowerCase();
}

function revision(input:unknown):number {
    if (typeof input!=='number'||!Number.isInteger(input)||input<0||input>MAX_HISTORY) {
        throw new PlaceReadError(400,'INVALID_HISTORY_REVISION','Invalid Place history revision.');
    }
    return input;
}

export function validateHistoryQuery(query:unknown) {
    const input=fields(query,['sourceKey','expectedManifestSha256']);
    return {sourceKey:validateSourceScope(input.sourceKey),expectedManifestSha256:digest(input.expectedManifestSha256)};
}

export function validateHistoryLegacyQuery(query:unknown) {
    const input=fields(query,['sourceKey','expectedManifestSha256','mappedinId','historyRevision']);
    const {historyRevision,...lookup}=input;
    const base=validateLegacyLinkQuery(lookup);
    if (historyRevision===undefined) return {...base,historyRevision:undefined};
    if (typeof historyRevision!=='string'||!/^(?:0|[1-9][0-9]{0,2})$/.test(historyRevision)) {
        throw new PlaceReadError(400,'INVALID_HISTORY_REVISION','A numeric Place history revision is required.');
    }
    return {...base,historyRevision:revision(Number(historyRevision))};
}

export function validateHistoryPreview(input:unknown,save=false) {
    const allowed=['sourceKey','expectedManifestSha256','expectedRevision','operation','fromPlaceIds','toPlaceIds','decisions'];
    const {expectedRevision,decisions,reviewSha256,idempotencyKey,...selection}=fields(input,
        save?[...allowed,'reviewSha256','idempotencyKey']:allowed);
    return {
        selection:validatePlaceChangeQuery(selection),
        expectedRevision:revision(expectedRevision),
        decisions:validateFieldDecisions(decisions),
        ...(save?{reviewSha256:digest(reviewSha256),idempotencyKey:uuid(idempotencyKey)}:{})
    };
}
type HistoryInput=ReturnType<typeof validateHistoryPreview>;

export async function readPlaceHistory(tx:sql.Transaction,types:typeof import('mssql'),release:Release):Promise<SavedEntry[]> {
    const state=await tx.request().query("SELECT OBJECT_ID(N'dbo.PortalPlaceReviewHistory',N'U') AS tableId");
    if (!state.recordset[0]?.tableId) {
        throw new PlaceReadError(503,'WP08_SCHEMA_REQUIRED','Apply the WP08 migration on staging first.');
    }
    const result=await tx.request().input('releaseId',types.UniqueIdentifier,release.releaseId).query(`
        SELECT Revision,ManifestSha256,RequestId,RequestSha256,EntrySha256,EntryJson,CreatedAt,Actor
        FROM dbo.PortalPlaceReviewHistory WHERE ReleaseId=@releaseId ORDER BY Revision;`);
    return result.recordset.map((row,index)=>{
        const entry:HistoryEntry=JSON.parse(row.EntryJson);
        if (row.Revision!==index+1||row.ManifestSha256!==release.manifestSha256||
            entry.revision!==row.Revision||hashJson(entry)!==row.EntrySha256) {
            throw new PlaceReadError(409,'PLACE_HISTORY_INTEGRITY','Saved Place review history no longer matches this release.');
        }
        return {...entry,createdAt:new Date(row.CreatedAt).toISOString(),actor:row.Actor,
            requestId:row.RequestId.toLowerCase(),requestSha256:row.RequestSha256};
    });
}

export function historyView(release:Release,entries:SavedEntry[]) {
    const customFields=(release.snapshot.placeProfiles?.registry.fields??[])
        .map(({id,label,type,required})=>({id,label,type,required}));
    return {mode:'staging-place-history',releaseId:release.releaseId,manifestSha256:release.manifestSha256,
        revision:entries.length,customFields,entries:entries.map(({requestId,requestSha256,...entry})=>entry),
        applyAllowed:false,navigationAllowed:false};
}

function projectedPlace(release:Release,placeId:string) {
    const p=release.snapshot.places.find(place=>place.PlaceId.toLowerCase()===placeId);
    if (!p) throw new PlaceReadError(409,'UNKNOWN_SUCCESSOR','A proposed successor is missing from the selected release.');
    const binding=release.snapshot.bindings.geometry.find(entry=>entry.PlaceId.toLowerCase()===placeId);
    const floor=release.snapshot.floors.registry.find(entry=>entry.FloorId?.toLowerCase()===binding?.FloorId?.toLowerCase());
    return {placeId,name:p.VN||p.Name||null,identityKind:p.IdentityKind,lifecycle:p.Lifecycle,
        floorKey:floor?.LegacyFloorKey??null,areaListId:p.LegacyAreaListID};
}

export function legacyHistoryView(release:Release,input:ReturnType<typeof validateHistoryLegacyQuery>,entries:SavedEntry[]) {
    const baseline=buildLegacyLinkReview(release,input);
    if (input.historyRevision===undefined) return baseline;
    if (input.historyRevision>entries.length) {
        throw new PlaceReadError(404,'HISTORY_REVISION_NOT_FOUND','The selected Place history revision was not found.');
    }
    const predecessorPlaceIds=baseline.candidates.map(place=>place.placeId);
    const edges=entries.slice(0,input.historyRevision).flatMap(entry=>entry.relations);
    const leaves=resolveRelationSuccessors(edges,predecessorPlaceIds,release.snapshot.places.map(place=>place.PlaceId));
    const changed=leaves.join(',')!==predecessorPlaceIds.slice().sort().join(',');
    const candidates=changed?leaves.map(placeId=>projectedPlace(release,placeId)):baseline.candidates;
    return {...baseline,historyRevision:input.historyRevision,kind:changed?'reviewed-successors':'snapshot',
        ...(changed?{predecessorPlaceIds}:{}),candidates,
        status:candidates.length===0?'missing':candidates.length===1?'unique':'ambiguous'};
}

function reviewHistory(release:Release,entries:SavedEntry[],input:HistoryInput) {
    assertReleaseReviewContext(release,input.selection);
    if (input.expectedRevision!==entries.length) {
        throw new PlaceReadError(409,'PLACE_HISTORY_CONFLICT','Place review history advanced. Load the new revision.');
    }
    const plan=buildPlaceChangePreview(release,input.selection);
    const content=buildFieldDecisionPreview(release,plan,input.decisions);
    const edges=entries.flatMap(entry=>entry.relations);
    assertRelationGraph([...edges,...plan.relations],release.snapshot.places.map(place=>place.PlaceId));
    // A Place's successor set is chosen in one reviewed operation.
    if (plan.relations.some(edge=>edges.some(prior=>prior.fromPlaceId===edge.fromPlaceId))) {
        throw new PlaceReadError(409,'PREDECESSOR_ALREADY_REVIEWED','This predecessor already has saved successors in this release.');
    }
    if (plan.occupancy && entries.some(entry=>entry.occupancy?.servicePlaceId===plan.occupancy.servicePlaceId)) {
        throw new PlaceReadError(409,'SERVICE_MOVE_ALREADY_REVIEWED','This service already has a saved occupancy proposal.');
    }
    // Every diff is computed against the immutable release. Refuse overlapping
    // field edits or copy sources that an earlier decision would modify.
    const fieldKey=(placeId:string,field:string)=>placeId+':'+field;
    const priorWrites=new Set(entries.flatMap(entry=>entry.decisions)
        .flatMap(decision=>[
            ...(decision.action==='keep'?[]:[fieldKey(decision.targetPlaceId,decision.field)]),
            ...(decision.action==='move'?[fieldKey(decision.fromPlaceId,decision.field)]:[])
        ]));
    for (const decision of input.decisions) {
        if (priorWrites.has(fieldKey(decision.targetPlaceId,decision.field))||
            decision.fromPlaceId&&priorWrites.has(fieldKey(decision.fromPlaceId,decision.field))) {
            throw new PlaceReadError(409,'FIELD_ALREADY_REVIEWED','This field depends on an earlier decision in the same release.');
        }
    }
    const canSave=entries.length<MAX_HISTORY && content.blockers.length===0 &&
        (plan.relations.length>0||plan.occupancy!==null&&!plan.blockers.some(item=>item.code==='MULTIPLE_CURRENT_OCCUPANCIES'));
    const result={mode:'staging-place-history-preview',releaseId:release.releaseId,manifestSha256:release.manifestSha256,
        revision:entries.length,plan,content,canSave,applyAllowed:false,navigationAllowed:false};
    return {...result,reviewSha256:hashJson({result,decisions:input.decisions})};
}

export async function previewPlaceHistory(tx:sql.Transaction,types:typeof import('mssql'),release:Release,input:HistoryInput) {
    return reviewHistory(release,await readPlaceHistory(tx,types,release),input);
}

export async function appendPlaceHistory(tx:sql.Transaction,types:typeof import('mssql'),release:Release,input:HistoryInput,actor:string) {
    assertReleaseReviewContext(release,input.selection);
    const entries=await readPlaceHistory(tx,types,release);
    const requestSha256=hashJson({...input,actor});
    const previous=entries.find(entry=>entry.requestId===input.idempotencyKey);
    if (previous) {
        if (previous.requestSha256!==requestSha256) {
            throw new PlaceReadError(409,'PLACE_HISTORY_IDEMPOTENCY_CONFLICT','This key belongs to a different Place review.');
        }
        return historyView(release,entries);
    }
    const preview=reviewHistory(release,entries,input);
    if (!preview.canSave||preview.reviewSha256!==input.reviewSha256) {
        throw new PlaceReadError(409,'PLACE_HISTORY_REVIEW_REQUIRED','A valid matching Place review is required before saving.');
    }
    const entry:HistoryEntry={revision:entries.length+1,operation:preview.plan.operation,
        fromPlaceIds:input.selection.fromPlaceIds,toPlaceIds:input.selection.toPlaceIds,
        relations:preview.plan.relations,occupancy:preview.plan.occupancy,decisions:input.decisions};
    await tx.request().input('release',types.UniqueIdentifier,release.releaseId)
        .input('version',types.Int,entry.revision).input('manifest',types.Char(64),release.manifestSha256)
        .input('requestId',types.UniqueIdentifier,input.idempotencyKey).input('requestHash',types.Char(64),requestSha256)
        .input('entryHash',types.Char(64),hashJson(entry)).input('entry',types.NVarChar(types.MAX),JSON.stringify(entry))
        .input('actor',types.NVarChar(200),actor).query(`
            INSERT dbo.PortalPlaceReviewHistory (ReleaseId,Revision,ManifestSha256,RequestId,RequestSha256,EntrySha256,EntryJson,Actor)
            VALUES (@release,@version,@manifest,@requestId,@requestHash,@entryHash,@entry,@actor);`);
    return historyView(release,await readPlaceHistory(tx,types,release));
}
