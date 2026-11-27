import {randomUUID} from 'node:crypto';
import type sql from 'mssql';
import {PlaceReadError} from '../places/placeRepository';
import {PlaceContentError} from '../places/placeContentModel';
import {buildRelease,exactKeys,hashJson,ReleaseError,sourceAuthority,uuid,type Release,type Snapshot} from '../releases/manifest';
import {insertRelease,loadRelease,runReleaseRequest} from '../releases/manifestRepository';
import {assertReleaseReviewContext} from './legacyLinkReview';
import {buildPlaceChangePreview} from './placeChangePreview';
import {buildFieldDecisionPreview} from './placeFieldDecisions';
import {readPlaceHistory,validateHistoryQuery,type HistoryEntry} from './placeHistory';
import {materializePlaceContentCandidate} from './placeCandidateSnapshot';

function revision(value:unknown):number {
    if (typeof value!=='number'||!Number.isSafeInteger(value)||value<1||value>100)
        throw new PlaceReadError(400,'INVALID_HISTORY_REVISION','Choose a saved Place history revision.');
    return value;
}

export function validateCandidatePreview(input:unknown) {
    exactKeys(input,['sourceKey','expectedManifestSha256','historyRevision']);
    const {sourceKey,expectedManifestSha256,historyRevision}=input as Record<string,unknown>;
    if (typeof historyRevision!=='string'||!/^[1-9][0-9]{0,2}$/.test(historyRevision))
        throw new PlaceReadError(400,'INVALID_HISTORY_REVISION','Choose a saved Place history revision.');
    return {...validateHistoryQuery({sourceKey,expectedManifestSha256}),historyRevision:revision(Number(historyRevision))};
}

export function validateCandidateApply(input:unknown) {
    exactKeys(input,['sourceKey','expectedManifestSha256','historyRevision','historyHeadRevision','reviewSha256','idempotencyKey']);
    const {sourceKey,expectedManifestSha256,historyRevision,historyHeadRevision,reviewSha256,idempotencyKey}=input as Record<string,unknown>;
    if (typeof reviewSha256!=='string'||!/^[a-f0-9]{64}$/i.test(reviewSha256))
        throw new PlaceReadError(400,'INVALID_CANDIDATE_HASH','Review the content candidate before creating it.');
    return {...validateHistoryQuery({sourceKey,expectedManifestSha256}),historyRevision:revision(historyRevision),
        historyHeadRevision:revision(historyHeadRevision),reviewSha256:reviewSha256.toLowerCase(),idempotencyKey:uuid(idempotencyKey)};
}

export function validateCandidateRollback(input:unknown) {
    exactKeys(input,['sourceKey','expectedManifestSha256','idempotencyKey']);
    const {sourceKey,expectedManifestSha256,idempotencyKey}=input as Record<string,unknown>;
    return {...validateHistoryQuery({sourceKey,expectedManifestSha256}),idempotencyKey:uuid(idempotencyKey)};
}

function assertBase(release:Release) {
    if (release.manifest.wp08Candidate)
        throw new PlaceReadError(409,'WP08_BASE_RELEASE_REQUIRED','Select the original release to build a content candidate.');
}

function assertProtectedSnapshot(base:Snapshot,candidate:Snapshot) {
    const nonContent=(snapshot:Snapshot)=>{
        const {places,information,placeProfiles,...protectedSections}=snapshot;
        return protectedSections;
    };
    if (sourceAuthority(base)!==sourceAuthority(candidate)||hashJson(nonContent(base))!==hashJson(nonContent(candidate))
        ||hashJson(base.placeProfiles?.registry??null)!==hashJson(candidate.placeProfiles?.registry??null)
        ||base.placeProfiles?.registryRevision!==candidate.placeProfiles?.registryRevision) {
        throw new ReleaseError(409,'WP08_PROTECTED_SNAPSHOT','The proposal would change protected release data.');
    }
}

function projectCandidate(base:Release,entry:HistoryEntry,head:number) {
    const plan=buildPlaceChangePreview(base,{sourceKey:base.manifest.mapArtifact.sourceKey,expectedManifestSha256:base.manifestSha256,
        operation:entry.operation,fromPlaceIds:entry.fromPlaceIds,toPlaceIds:entry.toPlaceIds});
    const content=buildFieldDecisionPreview(base,plan,entry.decisions);
    let snapshot:Snapshot|undefined;
    let changedCells=0;
    if (!content.blockers.length && content.items.length===entry.decisions.length && content.items.length>0) {
        try {
            ({snapshot,changedCells}=materializePlaceContentCandidate(base,content.items));
            assertProtectedSnapshot(base.snapshot,snapshot);
        } catch (error) {
            if (!(error instanceof ReleaseError||error instanceof PlaceReadError||error instanceof PlaceContentError)) throw error;
            content.blockers.push({code:error.code,detail:error.message});
            snapshot=undefined;
            changedCells=0;
        }
    }
    if (!content.blockers.length && !changedCells)
        content.blockers.push({code:'NO_CONTENT_CHANGES',detail:'The selected review does not change any content fields.'});
    const result={mode:'staging-wp08-content-candidate-preview',releaseId:base.releaseId,manifestSha256:base.manifestSha256,
        historyRevision:entry.revision,historyHeadRevision:head,canApply:!!snapshot&&changedCells>0&&!content.blockers.length,
        changedCells,applyAllowed:false,navigationAllowed:false,content,scope:'content-only'};
    return {snapshot,result:{...result,reviewSha256:hashJson({result,candidateSnapshotSha256:snapshot?hashJson(snapshot):null})}};
}

async function prepare(tx:sql.Transaction,types:typeof import('mssql'),base:Release,
    input:ReturnType<typeof validateCandidatePreview>) {
    assertReleaseReviewContext(base,input);
    assertBase(base);
    const entries=await readPlaceHistory(tx,types,base);
    const entry=entries[input.historyRevision-1];
    if (!entry) throw new PlaceReadError(404,'HISTORY_REVISION_NOT_FOUND','The selected Place history revision was not found.');
    return projectCandidate(base,entry,entries.length);
}

export async function previewPlaceCandidate(tx:sql.Transaction,types:typeof import('mssql'),base:Release,
    input:ReturnType<typeof validateCandidatePreview>) {
    return (await prepare(tx,types,base,input)).result;
}

function summary(candidate:Release,changedCells:number) {
    const marker=candidate.manifest.wp08Candidate;
    return {mode:'staging-wp08-content-candidate',operation:marker.operation,baseReleaseId:marker.baseReleaseId,
        candidateReleaseId:candidate.releaseId,candidateManifestSha256:candidate.manifestSha256,historyRevision:marker.historyRevision,
        changedCells,applyAllowed:false,navigationAllowed:false};
}

export async function applyPlaceCandidate(tx:sql.Transaction,types:typeof import('mssql'),base:Release,
    input:ReturnType<typeof validateCandidateApply>,actor:string) {
    assertReleaseReviewContext(base,input);
    assertBase(base);
    return runReleaseRequest(tx,types,input.idempotencyKey,{kind:'wp08-content-apply',baseReleaseId:base.releaseId,input,actor},async()=>{
        const {result,snapshot}=await prepare(tx,types,base,input);
        if (result.historyHeadRevision!==input.historyHeadRevision)
            throw new PlaceReadError(409,'PLACE_HISTORY_CONFLICT','Place review history advanced. Review the candidate again.');
        if (!result.canApply||result.reviewSha256!==input.reviewSha256||!snapshot)
            throw new PlaceReadError(409,'WP08_CANDIDATE_REVIEW_REQUIRED','A valid matching content candidate review is required.');
        const candidate=buildRelease({releaseId:randomUUID(),siteId:base.siteId,label:`WP08 nội dung · r${input.historyRevision} · ${base.label}`.slice(0,200),
            createdAt:new Date().toISOString(),createdBy:actor,restoredFromReleaseId:null,snapshot,
            wp08Candidate:{operation:'apply',baseReleaseId:base.releaseId,baseManifestSha256:base.manifestSha256,historyRevision:input.historyRevision}});
        await insertRelease(tx,types,candidate);
        return summary(candidate,result.changedCells);
    });
}

export async function rollbackPlaceCandidate(tx:sql.Transaction,types:typeof import('mssql'),applied:Release,
    input:ReturnType<typeof validateCandidateRollback>,actor:string) {
    assertReleaseReviewContext(applied,input);
    const marker=applied.manifest.wp08Candidate;
    if (marker?.operation!=='apply')
        throw new PlaceReadError(409,'WP08_APPLIED_CANDIDATE_REQUIRED','Select the applied WP08 content candidate to restore its base.');
    return runReleaseRequest(tx,types,input.idempotencyKey,{kind:'wp08-content-rollback',appliedReleaseId:applied.releaseId,input,actor},async()=>{
        const base=await loadRelease(tx,types,marker.baseReleaseId);
        assertBase(base);
        assertReleaseReviewContext(base,{sourceKey:input.sourceKey,expectedManifestSha256:marker.baseManifestSha256});
        assertProtectedSnapshot(base.snapshot,applied.snapshot);
        const candidate=buildRelease({releaseId:randomUUID(),siteId:base.siteId,label:`WP08 khôi phục · ${base.label}`.slice(0,200),
            createdAt:new Date().toISOString(),createdBy:actor,restoredFromReleaseId:base.releaseId,snapshot:base.snapshot,
            wp08Candidate:{...marker,operation:'rollback',appliedReleaseId:applied.releaseId}});
        await insertRelease(tx,types,candidate);
        return summary(candidate,0);
    });
}
