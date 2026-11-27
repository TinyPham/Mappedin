import sql from 'mssql';
import { hashJson, ReleaseError } from '../releases/manifest';
import { assertPortalReleaseDatabase } from '../releases/manifestRepository';
import {
    emptyRuntimeConfigData, projectRuntimeConfigDraft, runtimeConfigRevisionConflict,
    type RuntimeConfigDraftProposal, type RuntimeConfigDraftState, type validateRuntimeConfigDraftApply
} from './runtimeConfigDraft';
import { runtimeConfigBoundary, savedRuntimeScopes, validateRuntimeConfigData, type RuntimeConfigData } from './runtimeConfig';

type HistoryMetadata = {
    Revision: number;
    ExpectedRevision: number;
    RestoreRevision: number | null;
    Digest: string;
    Actor: string;
    CreatedAt: Date;
};
type HistoryRow = HistoryMetadata & { DataJson: string; DataSha256: string; RequestSha256: string };
const historyFields = 'Revision, ExpectedRevision, RestoreRevision, Digest, Actor, CreatedAt';
const historyOutput = historyFields.split(', ').map(field => 'inserted.' + field).join(', ');

export async function withRuntimeConfigDraft<T>(
    pool: sql.ConnectionPool, write: boolean, work: (tx: sql.Transaction) => Promise<T>
): Promise<T> {
    const tx = pool.transaction();
    await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
    try {
        await assertPortalReleaseDatabase(tx);
        const { recordset: [lock] } = await tx.request().query<{ lockStatus: number }>(`
            DECLARE @lock int;
            EXEC @lock=sys.sp_getapplock @Resource=N'WP13:site:default', @LockMode=N'${write ? 'Exclusive' : 'Shared'}',
                @LockOwner=N'Transaction', @LockTimeout=15000;
            SELECT @lock AS lockStatus;
        `);
        if (!lock || lock.lockStatus < 0) {
            throw new ReleaseError(409, 'RUNTIME_CONFIG_BUSY', 'Another draft operation is in progress. Retry the same request.');
        }
        const { recordset: [schema] } = await tx.request().query<{ head: number | null; history: number | null }>(`
            SELECT OBJECT_ID(N'dbo.PortalRuntimeConfigDraftHead',N'U') AS head,
                OBJECT_ID(N'dbo.PortalRuntimeConfigDraftHistory',N'U') AS history;
        `);
        if (!schema?.head || !schema.history) {
            throw new ReleaseError(503, 'WP13_SCHEMA_REQUIRED', 'Apply the runtime configuration draft migration to staging first.');
        }
        const result = await work(tx);
        await tx.commit();
        return result;
    } catch (error) {
        await tx.rollback().catch(() => {});
        throw error;
    }
}

function integrityError() {
    return new ReleaseError(409, 'RUNTIME_CONFIG_INTEGRITY', 'The stored runtime configuration draft failed its integrity check.');
}

function decode(row: HistoryRow) {
    try {
        const data = validateRuntimeConfigData(JSON.parse(row.DataJson));
        if (hashJson(data) !== row.DataSha256) throw integrityError();
        return data;
    } catch {
        throw integrityError();
    }
}

function entry(row: HistoryMetadata) {
    return {
        revision: row.Revision,
        expectedRevision: row.ExpectedRevision,
        digest: row.Digest,
        actor: row.Actor,
        createdAt: row.CreatedAt.toISOString(),
        restoreRevision: row.RestoreRevision
    };
}

async function readRevision(tx: sql.Transaction, revision: number) {
    if (revision === 0) return emptyRuntimeConfigData();
    const { recordset: [row] } = await tx.request().input('revision', sql.Int, revision).query<HistoryRow>(`
        SELECT DataJson, DataSha256 FROM dbo.PortalRuntimeConfigDraftHistory
        WHERE SiteId=N'default' AND Revision=@revision;
    `);
    if (!row) throw integrityError();
    return decode(row);
}

async function readHead(tx: sql.Transaction): Promise<RuntimeConfigDraftState> {
    const { recordset: [head] } = await tx.request().query<{ Revision: number }>(`
        SELECT Revision FROM dbo.PortalRuntimeConfigDraftHead WHERE SiteId=N'default';
    `);
    if (!head) throw integrityError();
    return { revision: head.Revision, data: await readRevision(tx, head.Revision) };
}

export async function readRuntimeConfigDraft(tx: sql.Transaction) {
    const state = await readHead(tx);
    const { recordset } = await tx.request().input('headRevision', sql.Int, state.revision).query<HistoryMetadata>(`
        SELECT ${historyFields} FROM dbo.PortalRuntimeConfigDraftHistory
        WHERE SiteId=N'default' AND Revision<=@headRevision ORDER BY Revision DESC;
    `);
    return { ...runtimeConfigBoundary, ...state, dataSha256: hashJson(state.data), history: recordset.map(entry) };
}

export async function assertRuntimeScopeReferences(tx: sql.Transaction, data: RuntimeConfigData) {
    const refs = savedRuntimeScopes.flatMap(scope => Object.keys(data.scoped?.[scope] ?? {}).map(id => ({ scope, id })));
    if (!refs.length) return;
    const { recordset: [missing] } = await tx.request()
        .input('refs', sql.NVarChar(sql.MAX), JSON.stringify(refs)).query<{ scope: string; id: string }>(`
            SELECT TOP(1) refs.scope, refs.id
            FROM OPENJSON(@refs) WITH (scope nvarchar(16), id nvarchar(100)) refs
            WHERE (refs.scope=N'floors' AND NOT EXISTS (SELECT 1 FROM dbo.PortalFloorRegistry
                       WHERE FloorId=TRY_CONVERT(uniqueidentifier,refs.id) AND Lifecycle=N'published'))
               OR (refs.scope=N'categories' AND NOT EXISTS (SELECT 1 FROM dbo.Categories
                       WHERE CategoryID=TRY_CONVERT(int,refs.id)))
               OR (refs.scope=N'places' AND NOT EXISTS (SELECT 1 FROM dbo.PortalPlaceRegistry
                       WHERE PlaceId=TRY_CONVERT(uniqueidentifier,refs.id) AND Lifecycle=N'published'))
               OR (refs.scope=N'kiosks' AND NOT EXISTS (SELECT 1 FROM dbo.KioskDevices
                       WHERE KioskId=refs.id AND IsActive=1));
        `);
    if (missing) throw new ReleaseError(409, 'RUNTIME_SCOPE_NOT_FOUND',
        `The runtime scope ${missing.scope}/${missing.id} is unavailable in the staging registry.`);
}

async function reviewProposal(tx: sql.Transaction, head: RuntimeConfigDraftState, proposal: RuntimeConfigDraftProposal) {
    if (head.revision !== proposal.expectedRevision) throw runtimeConfigRevisionConflict();
    const data = proposal.data ?? await readRevision(tx, proposal.restoreRevision);
    await assertRuntimeScopeReferences(tx, data);
    return projectRuntimeConfigDraft(head, data, proposal.restoreRevision ?? null);
}

export async function previewRuntimeConfigDraft(tx: sql.Transaction, proposal: RuntimeConfigDraftProposal) {
    return reviewProposal(tx, await readHead(tx), proposal);
}

export async function applyRuntimeConfigDraft(
    tx: sql.Transaction, input: ReturnType<typeof validateRuntimeConfigDraftApply>, actor: string
) {
    const requestSha256 = hashJson({ input, actor });
    const { recordset: [existing] } = await tx.request()
        .input('idempotencyKey', sql.UniqueIdentifier, input.idempotencyKey).query<HistoryRow>(`
            SELECT ${historyFields}, RequestSha256, DataJson, DataSha256
            FROM dbo.PortalRuntimeConfigDraftHistory WHERE SiteId=N'default' AND IdempotencyKey=@idempotencyKey;
        `);
    const head = await readHead(tx);
    if (existing) {
        if (existing.RequestSha256 !== requestSha256) {
            throw new ReleaseError(409, 'RUNTIME_CONFIG_REQUEST_CONFLICT', 'This idempotency key belongs to another draft request.');
        }
        if (existing.Revision > head.revision) throw integrityError();
        return { revision: existing.Revision, data: decode(existing), entry: entry(existing), replayed: true };
    }
    const reviewed = await reviewProposal(tx, head, input.proposal);
    if (reviewed.digest !== input.digest) {
        throw new ReleaseError(409, 'RUNTIME_CONFIG_PREVIEW_REQUIRED', 'Review the exact draft before applying it.');
    }

    const { data, expectedRevision, restoreRevision, digest } = reviewed;
    const revision = expectedRevision + 1;
    const { recordset: [saved] } = await tx.request()
        .input('revision', sql.Int, revision).input('expectedRevision', sql.Int, expectedRevision)
        .input('restoreRevision', sql.Int, restoreRevision).input('digest', sql.Char(64), digest)
        .input('idempotencyKey', sql.UniqueIdentifier, input.idempotencyKey)
        .input('requestSha256', sql.Char(64), requestSha256).input('dataSha256', sql.Char(64), hashJson(data))
        .input('dataJson', sql.NVarChar(sql.MAX), JSON.stringify(data)).input('actor', sql.NVarChar(200), actor)
        .query<HistoryMetadata>(`
            INSERT dbo.PortalRuntimeConfigDraftHistory
                (SiteId, Revision, ExpectedRevision, RestoreRevision, Digest, IdempotencyKey, RequestSha256, DataSha256, DataJson, Actor)
            OUTPUT ${historyOutput}
            VALUES (N'default', @revision, @expectedRevision, @restoreRevision, @digest, @idempotencyKey,
                @requestSha256, @dataSha256, @dataJson, @actor);
        `);
    const result = await tx.request().input('revision', sql.Int, revision)
        .input('expectedRevision', sql.Int, expectedRevision).query(`
            UPDATE dbo.PortalRuntimeConfigDraftHead SET Revision=@revision
            WHERE SiteId=N'default' AND Revision=@expectedRevision;
        `);
    if (result.rowsAffected[0] !== 1) throw runtimeConfigRevisionConflict();
    return { revision, data, entry: entry(saved), replayed: false };
}
