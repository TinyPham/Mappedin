import {randomUUID} from 'node:crypto';
import type sql from 'mssql';
import {buildRelease, hashJson, ReleaseError, sourceAuthority, type Release} from './manifest';
import {assignment, captureSnapshot, insertRelease, loadRelease} from './manifestRepository';

type SqlTypes = typeof import('mssql');
type Scope = {siteId:'default'; channelId:string};
type BindingInput = {
    scope:Scope;
    operation:'publish'|'rollback';
    candidateReleaseId:string;
    candidateManifestSha256:string;
    baseRevision:number;
    baseReleaseId:string|null;
};
type ApprovalInput = BindingInput & {
    approvalPreviewSha256:string;
    approvalId:string;
    actor:string;
    reason:string;
};
type WorkflowInput = {scope:Scope; approvalId:string; actor:string};
type ScheduleInput = WorkflowInput & {runAt:Date};
type ApprovalBinding = Awaited<ReturnType<typeof reviewedContext>>['binding'];
type StoredBinding = ApprovalBinding & {approvalPreviewSha256:string};
type ApprovalRow = {
    ApprovalId:string;
    ChannelId:string;
    CandidateReleaseId:string;
    ApprovalJson:string;
    RequestSha256:string;
    ApprovedBy:string;
    Reason:string;
    Status:'approved'|'scheduled'|'running'|'applied'|'rejected';
    RunAt:Date|null;
    ScheduledBy:string|null;
    AppliedReleaseId:string|null;
    AppliedEventId:string|null;
    RejectedCode:string|null;
};

async function reviewedContext(tx:sql.Transaction, types:SqlTypes, input:BindingInput) {
    const {scope, operation, candidateReleaseId, candidateManifestSha256, baseRevision, baseReleaseId} = input;
    const head = await assignment(tx, types, scope.channelId);
    if (head.revision !== baseRevision || head.activeReleaseId !== baseReleaseId) {
        throw new ReleaseError(409, 'RELEASE_CONFLICT', 'The staging channel head changed. Reload it before reviewing the candidate.');
    }
    const candidate = await loadRelease(tx, types, candidateReleaseId);
    if (candidate.manifestSha256 !== candidateManifestSha256) {
        throw new ReleaseError(409, 'CANDIDATE_HASH_MISMATCH', 'The stored candidate does not match the requested SHA-256.');
    }
    if (candidate.manifest.wp08Candidate) {
        throw new ReleaseError(409, 'WP08_REVIEW_CANDIDATE_ONLY', 'WP08 content candidates are for review only.');
    }
    const live = await captureSnapshot(tx);
    const sourceAuthorityEpoch = sourceAuthority(live);
    if (sourceAuthorityEpoch !== candidate.manifest.sourceAuthorityEpoch) {
        throw new ReleaseError(409, 'AUTHORITY_CHANGED', 'Current source, identities, taxonomy or floors differ from the candidate.');
    }
    const safetyEpoch = hashJson(live.operations);
    const binding = {formatVersion:1, ...scope, operation, candidateReleaseId, candidateManifestSha256,
        baseRevision, baseReleaseId, sourceAuthorityEpoch, safetyEpoch};
    return {candidate, binding, approvalPreviewSha256:hashJson(binding)};
}

export async function previewReleaseApproval(tx:sql.Transaction, types:SqlTypes, input:BindingInput) {
    const {candidate, binding, approvalPreviewSha256} = await reviewedContext(tx, types, input);
    return {...binding, approvalPreviewSha256,
        safetyChangedSinceCandidate:binding.safetyEpoch !== candidate.manifest.operationsVersion,
        approvalPersisted:false, publicRuntime:false};
}

async function readApproval(tx:sql.Transaction, types:SqlTypes, approvalId:string) {
    return (await tx.request().input('approvalId', types.UniqueIdentifier, approvalId).query<ApprovalRow>(`
        SELECT ApprovalId, ChannelId, CandidateReleaseId, ApprovalJson, RequestSha256, ApprovedBy, Reason,
            Status, RunAt, ScheduledBy, AppliedReleaseId, AppliedEventId, RejectedCode
        FROM dbo.PortalWp19ReleaseApprovals WHERE SiteId=N'default' AND ApprovalId=@approvalId`)).recordset[0];
}

function bindingInput(binding:ApprovalBinding):BindingInput {
    const {siteId, channelId, operation, candidateReleaseId, candidateManifestSha256, baseRevision, baseReleaseId} = binding;
    return {scope:{siteId, channelId}, operation, candidateReleaseId, candidateManifestSha256, baseRevision, baseReleaseId};
}

function storedBinding(row:ApprovalRow):StoredBinding {
    try {
        const {approvalPreviewSha256, ...binding} = JSON.parse(row.ApprovalJson) as StoredBinding;
        if (binding.formatVersion === 1 && binding.siteId === 'default' && binding.channelId === row.ChannelId
            && binding.candidateReleaseId === row.CandidateReleaseId.toLowerCase()
            && hashJson(binding) === approvalPreviewSha256 && hashJson({...bindingInput(binding), approvalPreviewSha256,
                approvalId:row.ApprovalId.toLowerCase(), actor:row.ApprovedBy, reason:row.Reason}) === row.RequestSha256) {
            return {...binding, approvalPreviewSha256};
        }
    } catch {
        // An unreadable binding cannot be used or replayed.
    }
    throw new ReleaseError(409, 'APPROVAL_INTEGRITY', 'Stored release approval metadata is invalid.');
}

function approvalResponse(approvalId:string, binding:StoredBinding) {
    return {...binding, approvalId, approvalPersisted:true, publicRuntime:false};
}

export async function persistReleaseApproval(tx:sql.Transaction, types:SqlTypes, input:ApprovalInput) {
    const {approvalId, actor, reason} = input;
    const requestHash = hashJson(input);
    const existing = await readApproval(tx, types, approvalId);
    if (existing) {
        if (existing.RequestSha256 !== requestHash) {
            throw new ReleaseError(409, 'IDEMPOTENCY_CONFLICT', 'This idempotency key belongs to another approval request.');
        }
        return approvalResponse(approvalId, storedBinding(existing));
    }
    const {binding, approvalPreviewSha256} = await reviewedContext(tx, types, input);
    assertPreviewHash(input.approvalPreviewSha256, approvalPreviewSha256);
    const approved = {...binding, approvalPreviewSha256};
    const result = await tx.request().input('approvalId', types.UniqueIdentifier, approvalId)
        .input('channel', types.NVarChar(50), binding.channelId)
        .input('candidate', types.UniqueIdentifier, binding.candidateReleaseId)
        .input('approval', types.NVarChar(types.MAX), JSON.stringify(approved))
        .input('requestHash', types.Char(64), requestHash)
        .input('actor', types.NVarChar(200), actor).input('reason', types.NVarChar(1000), reason).query(`
            INSERT dbo.PortalWp19ReleaseApprovals
                (ApprovalId,SiteId,ChannelId,CandidateReleaseId,ApprovalJson,RequestSha256,ApprovedBy,Reason)
            VALUES (@approvalId,N'default',@channel,@candidate,@approval,@requestHash,@actor,@reason)`);
    if (result.rowsAffected[0] !== 1) throw new ReleaseError(409, 'APPROVAL_CONFLICT', 'The approval could not be saved.');
    return approvalResponse(approvalId, approved);
}

async function readScopedApproval(tx:sql.Transaction, types:SqlTypes, {scope, approvalId}:WorkflowInput) {
    const row = await readApproval(tx, types, approvalId);
    if (!row || row.ChannelId !== scope.channelId) {
        throw new ReleaseError(404, 'APPROVAL_NOT_FOUND', 'Approval not found for this staging channel.');
    }
    return {row, binding:storedBinding(row)};
}

async function revalidate(tx:sql.Transaction, types:SqlTypes, binding:StoredBinding) {
    const current = await reviewedContext(tx, types, bindingInput(binding));
    assertPreviewHash(binding.approvalPreviewSha256, current.approvalPreviewSha256);
    return current.candidate;
}

function workflowRequest(tx:sql.Transaction, types:SqlTypes, input:WorkflowInput) {
    return tx.request().input('approvalId', types.UniqueIdentifier, input.approvalId)
        .input('channel', types.NVarChar(50), input.scope.channelId);
}

export async function scheduleReleaseApproval(tx:sql.Transaction, types:SqlTypes, input:ScheduleInput) {
    const {approvalId, scope, runAt, actor} = input;
    const {row, binding} = await readScopedApproval(tx, types, input);
    const response = {approvalId, ...scope, runAt:runAt.toISOString(), status:'scheduled'};
    if (row.Status !== 'approved') {
        if (row.RunAt?.getTime() === runAt.getTime() && row.ScheduledBy === actor) return response;
        throw new ReleaseError(409, 'SCHEDULE_CONFLICT', 'This approval already has a different schedule.');
    }
    await revalidate(tx, types, binding);
    const result = await workflowRequest(tx, types, input).input('runAt', types.DateTime2, runAt)
        .input('actor', types.NVarChar(200), actor).query(`
            UPDATE dbo.PortalWp19ReleaseApprovals SET Status=N'scheduled', RunAt=@runAt,
                ScheduledAt=SYSUTCDATETIME(), ScheduledBy=@actor
            WHERE SiteId=N'default' AND ChannelId=@channel AND ApprovalId=@approvalId AND Status=N'approved'`);
    if (result.rowsAffected[0] !== 1) throw new ReleaseError(409, 'SCHEDULE_CONFLICT', 'The approval schedule changed.');
    return response;
}

type RunResult = {status:'applied'; releaseId:string; eventId:string} | {status:'rejected'; code:string};

function runResponse(approvalId:string, baseRevision:number, result:RunResult) {
    return result.status === 'applied'
        ? {approvalId, ...result, assignment:{activeReleaseId:result.releaseId, revision:baseRevision + 1}}
        : {approvalId, ...result};
}

const rejectionCodes = new Set(['RELEASE_CONFLICT', 'CANDIDATE_HASH_MISMATCH', 'WP08_REVIEW_CANDIDATE_ONLY',
    'RELEASE_NOT_FOUND', 'RELEASE_INTEGRITY', 'INCOHERENT_SOURCE', 'AUTHORITY_CHANGED', 'APPROVAL_PREVIEW_CHANGED']);

// Claim, effect and terminal response share one SERIALIZABLE transaction and the WP05 site lock.
// A canceled transaction drops its uncommitted claim, so retry needs no lease expiry or cleanup.
export async function runScheduledRelease(tx:sql.Transaction, types:SqlTypes, input:WorkflowInput) {
    const {approvalId} = input;
    const {row, binding} = await readScopedApproval(tx, types, input);
    if (row.Status === 'applied') {
        return runResponse(approvalId, binding.baseRevision, {status:'applied',
            releaseId:row.AppliedReleaseId.toLowerCase(), eventId:row.AppliedEventId.toLowerCase()});
    }
    if (row.Status === 'rejected') {
        return runResponse(approvalId, binding.baseRevision, {status:'rejected', code:row.RejectedCode});
    }
    if (row.Status !== 'scheduled') {
        throw new ReleaseError(409, 'APPROVAL_NOT_SCHEDULED', 'The approval does not have a pending schedule.');
    }
    const token = randomUUID();
    const claim = await workflowRequest(tx, types, input).input('token', types.UniqueIdentifier, token).query(`
        UPDATE dbo.PortalWp19ReleaseApprovals SET Status=N'running', ClaimToken=@token
        WHERE SiteId=N'default' AND ChannelId=@channel AND ApprovalId=@approvalId
            AND Status=N'scheduled' AND RunAt<=SYSUTCDATETIME()`);
    if (claim.rowsAffected[0] !== 1) throw new ReleaseError(409, 'APPROVAL_NOT_DUE', 'The approval is not due to run.');

    let result:RunResult;
    let candidate:Release;
    try {
        candidate = await revalidate(tx, types, binding);
    } catch (error) {
        if (!(error instanceof ReleaseError) || !rejectionCodes.has(error.code)) throw error;
        result = {status:'rejected', code:error.code};
    }
    // Only pre-write revalidation errors become durable rejections. Any failed write
    // rolls the entire transaction back, including a rollback clone or assignment.
    if (!result) result = await applyRelease(tx, types, row, binding, candidate);
    const done = await workflowRequest(tx, types, input).input('token', types.UniqueIdentifier, token)
        .input('status', types.NVarChar(10), result.status)
        .input('actor', types.NVarChar(200), input.actor)
        .input('appliedRelease', types.UniqueIdentifier, result.status === 'applied' ? result.releaseId : null)
        .input('event', types.UniqueIdentifier, result.status === 'applied' ? result.eventId : null)
        .input('rejectedCode', types.NVarChar(64), result.status === 'rejected' ? result.code : null).query(`
            UPDATE dbo.PortalWp19ReleaseApprovals SET Status=@status, ClaimToken=NULL, FinishedAt=SYSUTCDATETIME(),
                FinishedBy=@actor, AppliedReleaseId=@appliedRelease, AppliedEventId=@event, RejectedCode=@rejectedCode
            WHERE SiteId=N'default' AND ChannelId=@channel AND ApprovalId=@approvalId AND Status=N'running' AND ClaimToken=@token`);
    if (done.rowsAffected[0] !== 1) {
        throw new ReleaseError(409, 'APPROVAL_CLAIM_LOST', 'The approval claim changed before the operation could finish.');
    }
    return runResponse(approvalId, binding.baseRevision, result);
}

async function applyRelease(tx:sql.Transaction, types:SqlTypes, approval:ApprovalRow, binding:StoredBinding,
    candidate:Release):Promise<RunResult> {
    const {siteId, channelId, operation, candidateReleaseId, candidateManifestSha256, baseReleaseId, baseRevision,
        sourceAuthorityEpoch, safetyEpoch, approvalPreviewSha256} = binding;
    let release = candidate;
    if (operation === 'rollback') {
        release = buildRelease({releaseId:randomUUID(), siteId, label:`Rollback: ${candidate.label}`.slice(0, 200),
            createdAt:new Date().toISOString(), createdBy:approval.ApprovedBy, restoredFromReleaseId:candidateReleaseId,
            snapshot:candidate.snapshot});
        await insertRelease(tx, types, release);
    }
    const changed = await tx.request().input('channel', types.NVarChar(50), channelId)
        .input('id', types.UniqueIdentifier, release.releaseId).input('expected', types.Int, baseRevision)
        .input('previous', types.UniqueIdentifier, baseReleaseId).query(baseRevision === 0
            ? `INSERT dbo.PortalReleaseAssignments(SiteId,ChannelId,ActiveReleaseId,Revision)
                SELECT N'default',@channel,@id,1 WHERE NOT EXISTS(
                    SELECT 1 FROM dbo.PortalReleaseAssignments WITH(UPDLOCK,HOLDLOCK) WHERE SiteId=N'default' AND ChannelId=@channel)`
            : `UPDATE dbo.PortalReleaseAssignments SET ActiveReleaseId=@id,Revision=Revision+1,UpdatedAt=SYSUTCDATETIME()
                WHERE SiteId=N'default' AND ChannelId=@channel AND Revision=@expected AND ActiveReleaseId=@previous`);
    if (changed.rowsAffected[0] !== 1) throw new ReleaseError(409, 'RELEASE_CONFLICT', 'Concurrent assignment change.');

    const revision = baseRevision + 1, eventId = randomUUID(), releaseId = release.releaseId;
    const payload = {eventId, siteId, channelId, releaseId, previousReleaseId:baseReleaseId, revision, operation,
        reason:approval.Reason, actor:approval.ApprovedBy, manifestSha256:release.manifestSha256, sourceAuthorityEpoch, safetyEpoch,
        approvalId:approval.ApprovalId.toLowerCase(), approvedCandidateReleaseId:candidateReleaseId,
        approvedCandidateManifestSha256:candidateManifestSha256, approvalPreviewSha256};
    const event = await tx.request().input('eventId', types.UniqueIdentifier, eventId).input('channel', types.NVarChar(50), channelId)
        .input('revision', types.Int, revision).input('releaseId', types.UniqueIdentifier, releaseId)
        .input('payload', types.NVarChar(types.MAX), JSON.stringify(payload)).query(`
            INSERT dbo.PortalReleaseOutbox(EventId,SiteId,ChannelId,Revision,ReleaseId,PayloadJson)
            VALUES(@eventId,N'default',@channel,@revision,@releaseId,@payload)`);
    if (event.rowsAffected[0] !== 1) throw new Error('WP19 outbox insert failed.');
    return {status:'applied', releaseId, eventId};
}

function assertPreviewHash(expected:string, actual:string) {
    if (expected !== actual) {
        throw new ReleaseError(409, 'APPROVAL_PREVIEW_CHANGED', 'The reviewed release binding changed. Request a new approval preview.');
    }
}
