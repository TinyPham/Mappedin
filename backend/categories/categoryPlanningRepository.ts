import type sql from 'mssql';
import {readPlaceProfileRegistry} from '../places/placeProfileRegistry';
import {PlaceReadError} from '../places/placeRepository';
import {exactKeys,hashJson,uuid} from '../releases/manifest';
import {projectCategoryChange,validateCategoryChange,validateCategoryDocument,type CategoryDraft,type CategoryEvidence} from './categoryPlanningModel';

const sourceKey='legacy-import:v1';
const safety={publishAllowed:false,publicRuntimeAllowed:false} as const;
type State={revision:number;drafts:CategoryDraft[]};
type Stored={Revision:number;DocumentJson:string;DocumentSha256:string};

export function validateCategoryPreview(input:unknown) {
    exactKeys(input,['expectedRevision','change']);
    const {expectedRevision,change}=input as Record<string,unknown>;
    if (typeof expectedRevision!=='number'||!Number.isInteger(expectedRevision)||expectedRevision<0||expectedRevision>=2147483647) {
        throw new PlaceReadError(400,'WP10_INVALID_REVISION','A valid expected revision is required.');
    }
    return {expectedRevision,change:validateCategoryChange(change)};
}

export function validateCategoryApply(input:unknown) {
    exactKeys(input,['expectedRevision','change','previewSha256','idempotencyKey']);
    const {previewSha256,idempotencyKey,...preview}=input as Record<string,unknown>;
    if (typeof previewSha256!=='string'||!/^[0-9a-f]{64}$/i.test(previewSha256)) {
        throw new PlaceReadError(400,'WP10_PREVIEW_REQUIRED','An exact category preview is required.');
    }
    return {...validateCategoryPreview(preview),previewSha256:previewSha256.toLowerCase(),idempotencyKey:uuid(idempotencyKey)};
}

function decode(row:Stored):State {
    try {
        const saved=JSON.parse(row.DocumentJson);
        if (!Number.isInteger(row.Revision)||row.Revision<1||hashJson(saved)!==row.DocumentSha256) throw Error('Bad draft digest.');
        return {revision:row.Revision,drafts:validateCategoryDocument(saved)};
    } catch {
        throw new PlaceReadError(409,'WP10_DOCUMENT_INTEGRITY','Stored category drafts failed integrity checks.');
    }
}

async function readHead(tx:sql.Transaction):Promise<State> {
    const [schema]=(await tx.request().query(`SELECT
        OBJECT_ID(N'dbo.PortalCategoryPlanningHead',N'U') AS head,
        OBJECT_ID(N'dbo.PortalCategoryPlanningAudit',N'U') AS audit;`)).recordset;
    if (!schema?.head||!schema?.audit) throw new PlaceReadError(503,'WP10_SCHEMA_REQUIRED','Apply the WP10 staging migration.');
    const [head]=(await tx.request().query<Stored>(`SELECT Revision,DocumentJson,DocumentSha256
        FROM dbo.PortalCategoryPlanningHead WHERE SiteId=N'default';`)).recordset;
    return head?decode(head):{revision:0,drafts:[]};
}

type Names=CategoryEvidence['legacyGroups'][number]['names'];
type LegacyMetadata=Names&{id:number;displayOrder:number|null;iconRef:string|null};
function toEvidence<T extends LegacyMetadata>({vi,en,zh,ja,ko,...rest}:T) {
    return {...rest,names:{vi,en,zh,ja,ko}};
}

async function readEvidence(tx:sql.Transaction,types:typeof import('mssql')) {
    const groups=await tx.request().query<LegacyMetadata&{childCount:number}>(`
        SELECT c.CategoryID AS id,c.CategoryName AS vi,c.EN AS en,c.ZH AS zh,c.JA AS ja,c.KO AS ko,
            c.DisplayOrder AS displayOrder,c.IconPath AS iconRef,
            (SELECT COUNT(*) FROM dbo.SubCategories s WHERE s.CategoryID=c.CategoryID) AS childCount
        FROM dbo.Categories c ORDER BY c.DisplayOrder,c.CategoryID;`);
    const children=await tx.request().query<LegacyMetadata&{categoryId:number;placeCount:number}>(`
        SELECT s.SubCategoryID AS id,s.CategoryID AS categoryId,s.SubCategoryName AS vi,s.EN AS en,s.ZH AS zh,
            s.JA AS ja,s.KO AS ko,s.DisplayOrder AS displayOrder,s.IconPath AS iconRef,
            (SELECT COUNT(DISTINCT p.PlaceId) FROM dbo.AreaCategory a
             JOIN dbo.PortalPlaceRegistry p ON p.LegacyAreaListID=a.AreaListID WHERE a.SubCategoryID=s.SubCategoryID) AS placeCount
        FROM dbo.SubCategories s ORDER BY s.CategoryID,s.DisplayOrder,s.SubCategoryID;`);
    const {registry,registryRevision}=await readPlaceProfileRegistry(tx,types);
    const evidence:CategoryEvidence={legacyGroups:groups.recordset.map(toEvidence),
        legacySubcategories:children.recordset.map(toEvidence),profileFields:registry.fields.map(({id,label,type})=>({id,label,type}))};
    return {evidence,registryRevision};
}

function snapshot(state:State,evidence:CategoryEvidence) {
    return {mode:'staging-category-planning',sourceKey,...state,...evidence,...safety};
}

export async function readCategoryPlanning(tx:sql.Transaction,types:typeof import('mssql')) {
    const state=await readHead(tx);
    return snapshot(state,(await readEvidence(tx,types)).evidence);
}

function project(state:State,context:Awaited<ReturnType<typeof readEvidence>>,input:ReturnType<typeof validateCategoryPreview>) {
    if (state.revision!==input.expectedRevision) {
        throw new PlaceReadError(409,'WP10_REVISION_CONFLICT','Category drafts changed. Reload and review the proposal.');
    }
    const {before,after,drafts}=projectCategoryChange(state.drafts,input.change,context.evidence);
    const payload={mode:'staging-category-planning-preview',revision:state.revision,change:input.change,before,after,...safety};
    const documentSha256=hashJson(drafts);
    return {drafts,documentSha256,preview:{...payload,previewSha256:hashJson({payload,documentSha256,context})}};
}

export async function previewCategoryPlanning(tx:sql.Transaction,types:typeof import('mssql'),input:ReturnType<typeof validateCategoryPreview>) {
    const state=await readHead(tx);
    return project(state,await readEvidence(tx,types),input).preview;
}

export async function applyCategoryPlanning(tx:sql.Transaction,types:typeof import('mssql'),
    input:ReturnType<typeof validateCategoryApply>,actor:string) {
    const head=await readHead(tx);
    const requestSha256=hashJson({input,actor});
    const [replay]=(await tx.request().input('requestId',types.UniqueIdentifier,input.idempotencyKey)
        .query<Stored&{RequestSha256:string}>(`SELECT Revision,DocumentJson,DocumentSha256,RequestSha256
            FROM dbo.PortalCategoryPlanningAudit WHERE SiteId=N'default' AND RequestId=@requestId;`)).recordset;
    const context=await readEvidence(tx,types);
    if (replay) {
        if (replay.RequestSha256!==requestSha256||replay.Revision>head.revision) {
            throw new PlaceReadError(409,'WP10_REQUEST_CONFLICT','This request key belongs to another proposal.');
        }
        return snapshot(decode(replay),context.evidence);
    }
    const {drafts,documentSha256,preview}=project(head,context,input);
    if (input.previewSha256!==preview.previewSha256) {
        throw new PlaceReadError(409,'WP10_PREVIEW_MISMATCH','The reviewed proposal or its evidence changed. Generate a fresh preview.');
    }
    const revision=head.revision+1;
    const request=()=>tx.request().input('revision',types.Int,revision)
        .input('json',types.NVarChar(types.MAX),JSON.stringify(drafts)).input('hash',types.Char(64),documentSha256);
    const saved=head.revision===0?await request().query(`INSERT dbo.PortalCategoryPlanningHead
        (SiteId,Revision,DocumentJson,DocumentSha256) VALUES (N'default',@revision,@json,@hash);`):
        await request().input('previous',types.Int,head.revision).query(`UPDATE dbo.PortalCategoryPlanningHead
            SET Revision=@revision,DocumentJson=@json,DocumentSha256=@hash WHERE SiteId=N'default' AND Revision=@previous;`);
    if (saved.rowsAffected[0]!==1) throw new PlaceReadError(409,'WP10_REVISION_CONFLICT','Category drafts changed. Reload and review the proposal.');
    await request().input('requestId',types.UniqueIdentifier,input.idempotencyKey).input('requestHash',types.Char(64),requestSha256)
        .input('delta',types.NVarChar(types.MAX),JSON.stringify({change:preview.change,before:preview.before,after:preview.after}))
        .input('actor',types.NVarChar(200),actor).query(`INSERT dbo.PortalCategoryPlanningAudit
            (SiteId,Revision,RequestId,RequestSha256,DocumentJson,DocumentSha256,DeltaJson,Actor)
            VALUES (N'default',@revision,@requestId,@requestHash,@json,@hash,@delta,@actor);`);
    return snapshot({revision,drafts},context.evidence);
}
