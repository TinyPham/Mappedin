import type {Application, Request, RequestHandler} from 'express';
import type sql from 'mssql';
import type {AdminUserRecord} from '../auth/adminUserRepository';
import {PlaceContentError} from '../places/placeContentModel';
import {requirePlaceContentSameOrigin} from '../places/placeContentRoutes';
import {exactKeys, ReleaseError, text, uuid, validateScope} from './manifest';
import {stagingTransaction} from './manifestRepository';
import type {registerReleaseRoutes} from './releaseRoutes';
import {persistReleaseApproval, previewReleaseApproval, runScheduledRelease, scheduleReleaseApproval} from './wp19ReleaseRepository';

const maxSqlInt = 2147483647;
const releasePath = '/api/admin/releases';

function isSha256(value:unknown):value is string {
    return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function isOperation(value:unknown):value is 'publish'|'rollback' {
    return value === 'publish' || value === 'rollback';
}

function readInteger(value:unknown, min:number, max:number, field:string) {
    if (typeof value === 'string' && /^(0|[1-9][0-9]{0,9})$/.test(value)) {
        const number = Number(value);
        if (number >= min && number <= max) return number;
    }
    throw new ReleaseError(400, 'INVALID_INPUT', `Invalid ${field}.`);
}

function auditInput({query}:Request) {
    exactKeys(query, ['siteId', 'channelId', 'afterRevision', 'limit']);
    return {scope:validateScope(query),
        afterRevision:readInteger(query.afterRevision ?? '0', 0, maxSqlInt, 'afterRevision'),
        limit:readInteger(query.limit ?? '50', 1, 100, 'limit')};
}

const bindingFields = ['siteId', 'channelId', 'operation', 'candidateManifestSha256', 'expectedRevision', 'expectedActiveReleaseId'];

function approvalBinding(value:Record<string, unknown>, id:string, fromQuery:boolean) {
    const {channelId} = validateScope(value);
    const {operation, candidateManifestSha256, expectedRevision, expectedActiveReleaseId} = value;
    if (!isOperation(operation) || !isSha256(candidateManifestSha256)) {
        throw new ReleaseError(400, 'INVALID_INPUT', 'A publish or rollback operation and candidate SHA-256 are required.');
    }
    const baseRevision = fromQuery ? readInteger(expectedRevision, 0, maxSqlInt - 1, 'expectedRevision') : expectedRevision;
    if (typeof baseRevision !== 'number' || !Number.isInteger(baseRevision) || baseRevision < 0 || baseRevision >= maxSqlInt) {
        throw new ReleaseError(400, 'INVALID_INPUT', 'Invalid expectedRevision.');
    }
    const baseReleaseId = expectedActiveReleaseId === (fromQuery ? 'null' : null) ? null : uuid(expectedActiveReleaseId);
    if ((baseRevision === 0) !== (baseReleaseId === null)) {
        throw new ReleaseError(400, 'INVALID_INPUT', 'The base must contain both a revision and release ID, or represent an empty channel.');
    }
    return {scope:{siteId:'default' as const, channelId}, operation, candidateReleaseId:uuid(id), candidateManifestSha256, baseRevision, baseReleaseId};
}

function previewInput({query, params}:Request) {
    exactKeys(query, bindingFields);
    return approvalBinding(query, params.id, true);
}

function approvalInput(req:Request, actor:string) {
    const {body, params} = req;
    exactKeys(body, [...bindingFields, 'approvalPreviewSha256', 'idempotencyKey', 'reason']);
    if (!isSha256(body.approvalPreviewSha256)) {
        throw new ReleaseError(400, 'INVALID_INPUT', 'An approval preview SHA-256 is required.');
    }
    return {...approvalBinding(body, params.id, false), approvalPreviewSha256:body.approvalPreviewSha256,
        approvalId:uuid(body.idempotencyKey), actor, reason:text(body.reason, 1000, 'reason')};
}

function verifiedDatabaseAdmin(req:Request) {
    const {admin, adminAccount, adminAuthMode} = req as Request & {
        admin?:{sub:string; role:string}; adminAccount?:AdminUserRecord; adminAuthMode?:string;
    };
    // requireAdmin has already verified the token against its database account.
    if (adminAuthMode !== 'database' || adminAccount?.isActive !== true || adminAccount.role !== 'admin'
        || admin?.role !== 'admin' || admin.sub !== adminAccount.username || !Number.isSafeInteger(adminAccount.id)
        || adminAccount.id < 1) {
        throw new ReleaseError(403, 'WP19_DATABASE_ADMIN_REQUIRED', 'An active database admin account is required.');
    }
    if (adminAccount.mustChangePassword !== false) {
        throw new ReleaseError(403, 'PASSWORD_CHANGE_REQUIRED', 'Change your password before managing release approvals.');
    }
    return text(admin.sub, 200, 'actor');
}

function workflowInput(req:Request, actor:string) {
    const {channelId} = validateScope(req.body);
    return {scope:{siteId:'default' as const, channelId}, approvalId:uuid(req.params.approvalId), actor};
}

function scheduleInput(req:Request, actor:string) {
    exactKeys(req.body, ['siteId', 'channelId', 'runAt']);
    const {runAt} = req.body;
    if (typeof runAt === 'string' && /^(?!0000)\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(runAt)) {
        const date = new Date(runAt);
        const canonical = runAt.length === 20 ? `${runAt.slice(0, -1)}.000Z` : runAt;
        if (Number.isFinite(date.getTime()) && date.toISOString() === canonical) return {...workflowInput(req, actor), runAt:date};
    }
    throw new ReleaseError(400, 'INVALID_INPUT', 'A valid UTC runAt timestamp is required.');
}

function runInput(req:Request, actor:string) {
    exactKeys(req.body, ['siteId', 'channelId']);
    return workflowInput(req, actor);
}

type AuditRow = Record<'EventId'|'ReleaseId'|'PreviousReleaseId'|'Revision'|'CreatedAt'|'Operation'|
    'ManifestSha256'|'SourceAuthorityEpoch'|'SafetyEpoch', unknown>;

function auditEvent(row:AuditRow) {
    const {EventId, ReleaseId, PreviousReleaseId, Revision, CreatedAt, Operation, ManifestSha256, SourceAuthorityEpoch, SafetyEpoch} = row;
    try {
        if (typeof Revision === 'number' && Number.isInteger(Revision) && Revision > 0 && Revision <= maxSqlInt
            && CreatedAt instanceof Date && Number.isFinite(CreatedAt.getTime()) && isOperation(Operation)
            && isSha256(ManifestSha256) && isSha256(SourceAuthorityEpoch) && isSha256(SafetyEpoch)) {
            return {eventId:uuid(EventId), releaseId:uuid(ReleaseId),
                previousReleaseId:PreviousReleaseId === null ? null : uuid(PreviousReleaseId), revision:Revision,
                operation:Operation, createdAt:CreatedAt.toISOString(), manifestSha256:ManifestSha256,
                sourceAuthorityEpoch:SourceAuthorityEpoch, safetyEpoch:SafetyEpoch};
        }
    } catch (error) {
        if (!(error instanceof ReleaseError)) throw error;
    }
    throw new ReleaseError(409, 'AUDIT_INTEGRITY', 'Stored release audit metadata is invalid.');
}

async function auditExport(tx:sql.Transaction, types:typeof import('mssql'), input:ReturnType<typeof auditInput>) {
    const {scope, afterRevision, limit} = input;
    // Outbox events commit with the assignment. Delivery and retry state do not affect the history.
    const {recordset} = await tx.request().input('channel', types.NVarChar(50), scope.channelId)
        .input('afterRevision', types.Int, afterRevision).input('pageSize', types.Int, limit + 1).query<AuditRow>(`
            SELECT TOP (@pageSize) EventId, ReleaseId, Revision, CreatedAt,
                JSON_VALUE(PayloadJson, '$.previousReleaseId') AS PreviousReleaseId,
                JSON_VALUE(PayloadJson, '$.operation') AS Operation,
                JSON_VALUE(PayloadJson, '$.manifestSha256') AS ManifestSha256,
                JSON_VALUE(PayloadJson, '$.sourceAuthorityEpoch') AS SourceAuthorityEpoch,
                JSON_VALUE(PayloadJson, '$.safetyEpoch') AS SafetyEpoch
            FROM dbo.PortalReleaseOutbox
            WHERE SiteId=N'default' AND ChannelId=@channel AND Revision>@afterRevision
            ORDER BY Revision ASC`);
    const events = recordset.slice(0, limit).map(auditEvent);
    return {...scope, formatVersion:1, afterRevision, events,
        nextAfterRevision:recordset.length > limit ? events[events.length - 1].revision : null};
}

// Register on the isolated staging host before the existing /releases/:id route.
export function registerWp19ReleaseRoutes(app:Application, dependencies:Parameters<typeof registerReleaseRoutes>[1] &
    {wp19ExecutionEnabled?:() => boolean}) {
    const {requireAdmin, enabled, getDbConnection, sql:types, wp19ExecutionEnabled} = dependencies;
    const handle = <Input>(parse:(req:Request, actor:string) => Input,
        work:(tx:sql.Transaction, types:typeof import('mssql'), input:Input) => Promise<unknown>,
        {write = false, attachment}:{write?:boolean; attachment?:string} = {}):RequestHandler => async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            if (!enabled()) throw new ReleaseError(503, 'WP05_DISABLED', 'WP05 staging control plane is disabled.');
            let actor:string;
            if (write) {
                if (!wp19ExecutionEnabled?.()) {
                    throw new ReleaseError(503, 'WP19_EXECUTION_DISABLED', 'WP19 staging execution is disabled.');
                }
                requirePlaceContentSameOrigin(req);
                actor = verifiedDatabaseAdmin(req);
            }
            const input = parse(req, actor);
            const db = await getDbConnection();
            if (!db) throw new ReleaseError(503, 'DATABASE_UNAVAILABLE', 'Staging database unavailable.');
            const data = await stagingTransaction(db, types, enabled(), tx => {
                if (write && !wp19ExecutionEnabled?.()) {
                    throw new ReleaseError(503, 'WP19_EXECUTION_DISABLED', 'WP19 staging execution is disabled.');
                }
                return work(tx, types, input);
            }, write);
            if (attachment) res.attachment(attachment);
            res.json(data);
        } catch (error) {
            if (error instanceof ReleaseError || error instanceof PlaceContentError) {
                return void res.status(error.status).json({code:error.code, error:error.message});
            }
            res.status(500).json(write
                ? {code:'WP19_OPERATION_FAILED', error:'Staging release operation failed. Retry the same request.'}
                : {code:'WP19_READ_FAILED', error:'Unable to read staging release metadata.'});
        }
    };

    app.get(`${releasePath}/audit-export`, requireAdmin, handle(auditInput, auditExport, {attachment:'wp19-release-audit.json'}));
    app.get(`${releasePath}/:id/approval-preview`, requireAdmin, handle(previewInput, previewReleaseApproval));
    app.post(`${releasePath}/:id/approval`, requireAdmin, handle(approvalInput, persistReleaseApproval, {write:true}));
    app.post(`${releasePath}/approvals/:approvalId/schedule`, requireAdmin, handle(scheduleInput, scheduleReleaseApproval, {write:true}));
    app.post(`${releasePath}/approvals/:approvalId/run`, requireAdmin, handle(runInput, runScheduledRelease, {write:true}));
}
