import { createHash } from 'node:crypto';
import type sql from 'mssql';
import type { RequestHandler } from 'express';

export type ModelPayload = {
    uuid?: string; url?: string; name?: string; desc?: string;
    latitude?: number; longitude?: number; floorId?: string | null;
    rotation?: number[]; scale?: number[]; displayWebsite?: boolean | number; elevation?: number;
};
type Save = ModelPayload & { uuid: string; expectedRevision: number | null };
type Delete = { uuid: string; expectedRevision: number };
export type ModelEditorCommit = { operationId: string; saves: Save[]; deletes: Delete[] };
export type ModelEditorResult = { models: ReturnType<typeof mapModelRow>[]; deleted: string[] };

export class ModelEditorError extends Error {
    constructor(public status: number, public code: string, message: string, public uuid?: string) {
        super(message);
        this.name = 'ModelEditorError';
    }
}

export function mapModelRow(row: any) {
    const url = row.ModelURL || '';
    const baseName = url.split('/').pop()?.split('.')[0] || '';
    return {
        uuid: row.UUID, url, name: row.ModelName || '', desc: row.Description || '',
        latitude: parseFloat(row.Latitude), longitude: parseFloat(row.Longitude), floorId: row.FloorId,
        rotation: [row.RotationX, row.RotationY, row.RotationZ], scale: [row.ScaleX, row.ScaleY, row.ScaleZ],
        displayWebsite: row.DisplayWebsite ? 1 : 0, thumb: baseName ? `${baseName}.jpg` : null,
        elevation: row.Elevation != null ? parseFloat(row.Elevation) : 0, revision: Number(row.Revision)
    };
}

function invalid(message: string): never {
    throw new ModelEditorError(400, 'INVALID_MODEL_COMMIT', message);
}
function text(value: unknown, field: string, length: number, required = false): string {
    if (typeof value !== 'string' || value.length > length || (required && !value.trim())) {
        invalid(`${field} must be ${required ? 'a nonempty' : 'a'} string of at most ${length} characters`);
    }
    return value as string;
}
function identifier(value: unknown, field: string, length: number) {
    const result = text(value, field, length, true);
    // SQL UUID lookup is case insensitive. Excluding whitespace/Unicode also avoids collation aliases.
    if (!/^[A-Za-z0-9_.:-]+$/.test(result)) invalid(`${field} contains invalid characters`);
    return result;
}
function revision(value: unknown, nullable: boolean): number | null {
    if (nullable && value === null) return null;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= 2147483647) {
        invalid('expectedRevision must be a nonnegative SQL integer; only new saves may use null');
    }
    return value as number;
}
function number(value: unknown, field: string, max: number) {
    if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > max) {
        invalid(`${field} must be a finite number within SQL storage limits`);
    }
    return value as number;
}
function vector(value: unknown, field: string, fallback: number[], max: number) {
    if (value === undefined) return [...fallback];
    if (!Array.isArray(value) || value.length !== 3) invalid(`${field} must contain three numbers`);
    return (value as unknown[]).map(v => number(v, field, max));
}

export function modelFlbNumbers(model: { url?: string; desc?: string }): number[] {
    const numbers = new Set<number>();
    // Match the same decoded pathname used by the client manifest policy (including version URLs).
    try {
        const pathname = decodeURI(new URL(model.url || '', 'https://flb.invalid/').pathname);
        const match = pathname.match(/\/Model3D\/flb\/FLB-(\d+)\.glb$/i);
        if (match) numbers.add(Number(match[1]));
    } catch { /* Ordinary models may use other URL formats. */ }
    try {
        const proof = JSON.parse((model.desc || '').replace(/\s*\[PUBLIC\]\s*$/, ''));
        if (proof?.role === 'flb-signage' && proof.placementStatus === 'verified') numbers.add(Number(proof.flbNo));
    } catch { /* Non-JSON descriptions are supported by legacy model APIs. */ }
    return [...numbers].filter(n => Number.isSafeInteger(n) && n > 0);
}

function parseModel(value: any): ModelPayload & { uuid: string } {
    if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Each save must be a model');
    const display = value.displayWebsite ?? false;
    if (![true, false, 0, 1].includes(display)) invalid('displayWebsite must be boolean or 0/1');
    if (modelFlbNumbers(value).length > 1) invalid('FLB asset number and verified descriptor must agree');
    return {
        uuid: identifier(value.uuid, 'uuid', 50),
        url: text(value.url, 'url', 500, true),
        name: text(value.name ?? '', 'name', 200), desc: text(value.desc ?? '', 'desc', 500),
        latitude: number(value.latitude, 'latitude', 90), longitude: number(value.longitude, 'longitude', 180),
        floorId: value.floorId == null || value.floorId === '' ? null : text(value.floorId, 'floorId', 100),
        rotation: vector(value.rotation, 'rotation', [0, 0, 0], 999999.9999),
        scale: vector(value.scale, 'scale', [1, 1, 1], 999999999999.9998),
        displayWebsite: display ? 1 : 0,
        elevation: number(value.elevation ?? 0, 'elevation', 99999999999999.98)
    };
}
function checkBatch(saves: unknown, deletes: unknown, limit = 500) {
    if (!Array.isArray(saves) || !Array.isArray(deletes)) invalid('saves and deletes must be arrays');
    if ((saves as any[]).length + (deletes as any[]).length > limit) invalid('At most 500 models per commit');
}
function checkDuplicates(saves: { uuid: string }[], deletes: { uuid: string }[]) {
    const seen = new Set<string>();
    for (const item of [...saves, ...deletes]) {
        const key = item.uuid.toLowerCase();
        if (seen.has(key)) invalid(`UUID appears more than once in commit: ${item.uuid}`);
        seen.add(key);
    }
}

export function parseModelEditorCommit(value: any): ModelEditorCommit {
    if (!value || typeof value !== 'object') invalid('Commit body is required');
    const operationId = identifier(value.operationId, 'operationId', 100);
    checkBatch(value.saves, value.deletes);
    const saves = value.saves.map((item: any) => ({ ...parseModel(item), expectedRevision: revision(item.expectedRevision, true) }));
    const deletes = value.deletes.map((item: any) => ({ uuid: identifier(item?.uuid, 'uuid', 50),
        expectedRevision: revision(item?.expectedRevision, false) as number }));
    checkDuplicates(saves, deletes);
    return { operationId, saves, deletes };
}

function bindModel(request: sql.Request, types: typeof sql, model: ModelPayload) {
    request.input('UUID', types.NVarChar(50), model.uuid)
        .input('ModelName', types.NVarChar(200), model.name)
        .input('Description', types.NVarChar(500), model.desc)
        .input('ModelURL', types.NVarChar(500), model.url)
        .input('Latitude', types.Decimal(18, 10), model.latitude)
        .input('Longitude', types.Decimal(18, 10), model.longitude)
        .input('FloorId', types.NVarChar(100), model.floorId)
        .input('DisplayWebsite', types.Bit, model.displayWebsite)
        .input('Elevation', types.Decimal(18, 4), model.elevation);
    for (const [field, values, precision, scale] of [
        ['Rotation', model.rotation, 10, 4], ['Scale', model.scale, 18, 6]
    ] as const) {
        ['X', 'Y', 'Z'].forEach((axis, index) => request.input(`${field}${axis}`, types.Decimal(precision, scale), values[index]));
    }
    return request;
}

async function writeBatch(db: sql.ConnectionPool, types: typeof sql,
    command: { operationId?: string; saves: Save[]; deletes: Delete[] }, legacy = false): Promise<ModelEditorResult> {
    const transaction = new types.Transaction(db);
    await transaction.begin(types.ISOLATION_LEVEL.SERIALIZABLE);
    try {
        // All API model writers share this transaction-owned lock. This also avoids SQL key-range
        // deadlocks between unrelated new UUIDs. Row/range locks protect against other SQL writers.
        await acquireModelWriteLock(transaction);
        const hash = createHash('sha256').update(JSON.stringify({ saves: command.saves, deletes: command.deletes })).digest('hex');
        if (command.operationId) {
            const previous = await transaction.request().input('OperationId', types.NVarChar(100), command.operationId)
                .query('SELECT [RequestHash],[ResponseJSON] FROM [dbo].[ModelEditorOperations] WITH (UPDLOCK,HOLDLOCK) WHERE [OperationId]=@OperationId');
            if (previous.recordset.length) {
                if (previous.recordset[0].RequestHash !== hash) {
                    throw new ModelEditorError(409, 'OPERATION_ID_REUSED', 'operationId already belongs to another commit');
                }
                const result = JSON.parse(previous.recordset[0].ResponseJSON);
                await transaction.commit();
                return result;
            }
        }
        const result: ModelEditorResult = { models: [], deleted: [] };
        for (const [kind, items] of [['save', command.saves], ['delete', command.deletes]] as const) {
            for (const item of items) {
                const current = (await transaction.request().input('UUID', types.NVarChar(50), item.uuid)
                    .query('SELECT [Revision],[IsDeleted] FROM [dbo].[Models3D] WITH (UPDLOCK,HOLDLOCK) WHERE [UUID]=@UUID')).recordset[0];
                if (legacy && kind === 'delete' && (!current || current.IsDeleted)) continue;
                if (current?.IsDeleted || (!legacy && (current
                    ? item.expectedRevision !== current.Revision
                    : kind === 'delete' || item.expectedRevision !== null))) {
                    throw new ModelEditorError(409, 'MODEL_CONFLICT', 'Model is stale, missing or deleted; reload before editing', item.uuid);
                }
                if (kind === 'delete') {
                    await transaction.request().input('UUID', types.NVarChar(50), item.uuid).query(`
                        UPDATE [dbo].[Models3D] SET [IsDeleted]=1,[Revision]=[Revision]+1,[UpdatedAt]=SYSDATETIME()
                        WHERE [UUID]=@UUID AND [IsDeleted]=0;`);
                    result.deleted.push(item.uuid);
                } else {
                    const request = bindModel(transaction.request(), types, item as Save);
                    const saved = current ? await request.query(`
                        UPDATE [dbo].[Models3D] SET [ModelName]=@ModelName,[Description]=@Description,[ModelURL]=@ModelURL,
                            [Latitude]=@Latitude,[Longitude]=@Longitude,[FloorId]=@FloorId,[FloorName]=NULL,
                            [RotationX]=@RotationX,[RotationY]=@RotationY,[RotationZ]=@RotationZ,
                            [ScaleX]=@ScaleX,[ScaleY]=@ScaleY,[ScaleZ]=@ScaleZ,[DisplayWebsite]=@DisplayWebsite,
                            [Elevation]=@Elevation,[UpdatedAt]=SYSDATETIME(),[Revision]=[Revision]+1
                        OUTPUT INSERTED.* WHERE [UUID]=@UUID AND [IsDeleted]=0;`)
                        : await request.query(`
                        INSERT INTO [dbo].[Models3D] ([UUID],[ModelName],[Description],[ModelURL],[Latitude],[Longitude],
                            [FloorId],[RotationX],[RotationY],[RotationZ],[ScaleX],[ScaleY],[ScaleZ],[DisplayWebsite],
                            [Elevation],[CreatedBy],[Revision]) OUTPUT INSERTED.*
                        VALUES (@UUID,@ModelName,@Description,@ModelURL,@Latitude,@Longitude,@FloorId,
                            @RotationX,@RotationY,@RotationZ,@ScaleX,@ScaleY,@ScaleZ,@DisplayWebsite,@Elevation,
                            N'model-editor',0);`);
                    result.models.push(mapModelRow(saved.recordset[0]));
                }
            }
        }
        const affectedFlbNumbers = new Set(command.saves.flatMap(modelFlbNumbers));
        if (affectedFlbNumbers.size) {
            // Validate final state, so one atomic commit may replace/delete a sign or swap numbers.
            // The shared writer lock + active row/range locks make concurrent duplicate creates safe.
            const active = await transaction.request().query(`
                SELECT [UUID],[ModelURL],[Description] FROM [dbo].[Models3D] WITH (UPDLOCK,HOLDLOCK)
                WHERE [IsDeleted]=0;`);
            const owners = new Map<number, string>();
            for (const row of active.recordset) {
                for (const no of modelFlbNumbers({ url: row.ModelURL, desc: row.Description })) {
                    if (!affectedFlbNumbers.has(no)) continue;
                    if (owners.has(no)) throw new ModelEditorError(409, 'DUPLICATE_FLB', `FLB ${no} already has an active model`, row.UUID);
                    owners.set(no, row.UUID);
                }
            }
        }
        if (command.operationId) {
            await transaction.request().input('OperationId', types.NVarChar(100), command.operationId)
                .input('RequestHash', types.Char(64), hash).input('ResponseJSON', types.NVarChar(types.MAX), JSON.stringify(result))
                .query('INSERT INTO [dbo].[ModelEditorOperations] ([OperationId],[RequestHash],[ResponseJSON]) VALUES (@OperationId,@RequestHash,@ResponseJSON)');
        }
        await transaction.commit();
        return result;
    } catch (error) {
        await transaction.rollback().catch(() => {}); // XACT_ABORT may have already rolled back.
        throw error;
    }
}

async function acquireModelWriteLock(transaction: sql.Transaction) {
    const lock = await transaction.request().query(`
        DECLARE @result int;
        EXEC @result = sys.sp_getapplock @Resource=N'model-editor-write-v1',
            @LockMode=N'Exclusive', @LockOwner=N'Transaction', @LockTimeout=10000;
        SELECT @result AS [LockResult];`);
    if (lock.recordset[0].LockResult < 0) throw new ModelEditorError(503, 'MODEL_EDITOR_BUSY', 'Model editor is busy; retry the same operation');
}

export async function syncModelOverviewFloor(db: sql.ConnectionPool, types: typeof sql, floorId: string) {
    text(floorId, 'overviewFloorId', 100, true);
    if (!floorId.startsWith('f_')) invalid('overviewFloorId must start with f_');
    const transaction = new types.Transaction(db);
    await transaction.begin(types.ISOLATION_LEVEL.SERIALIZABLE);
    try {
        await acquireModelWriteLock(transaction);
        const result = await transaction.request().input('RuntimeOverviewFloorId', types.NVarChar(100), floorId).query(`
            /* model-editor overview floor sync */
            UPDATE [dbo].[Models3D] SET [FloorId]=@RuntimeOverviewFloorId,
                [UpdatedAt]=SYSDATETIME(),[Revision]=[Revision]+1
            WHERE [IsDeleted]=0 AND [FloorId] LIKE N'f[_]%' AND [FloorId]<>@RuntimeOverviewFloorId;
            SELECT @@ROWCOUNT AS [UpdatedRows];`);
        await transaction.commit();
        return Number(result.recordset[0].UpdatedRows);
    } catch (error) { await transaction.rollback().catch(() => {}); throw error; }
}

export async function commitModelEditor(db: sql.ConnectionPool, types: typeof sql, value: unknown) {
    return writeBatch(db, types, parseModelEditorCommit(value));
}

// Compatibility writers have no revision precondition, but acquire the same locks, increment
// revisions and reject tombstones. They cannot provide optimistic concurrency for old clients.
export async function commitLegacyModels(db: sql.ConnectionPool, types: typeof sql, models: ModelPayload[], uuids: string[] = []) {
    checkBatch(models, uuids, Infinity);
    const saves = models.map(model => ({ ...parseModel(model), expectedRevision: null }));
    const deletes = uuids.map(uuid => ({ uuid: identifier(uuid, 'uuid', 50), expectedRevision: 0 }));
    // Legacy imports historically accepted repeated UUIDs, applying them in input order.
    return writeBatch(db, types, { saves, deletes }, true);
}

export function createModelEditorCommitHandler(dependencies: {
    getDbConnection: () => Promise<sql.ConnectionPool | null>; sql: typeof sql;
    commit?: typeof commitModelEditor;
}): RequestHandler {
    return async (req, res) => {
        try {
            const command = parseModelEditorCommit(req.body);
            const db = await dependencies.getDbConnection();
            if (!db) return res.status(503).json({ error: 'Database connection currently unavailable' });
            const result = await (dependencies.commit ?? commitModelEditor)(db, dependencies.sql, command);
            res.json(result);
        } catch (error) {
            if (error instanceof ModelEditorError) {
                return res.status(error.status).json({ error: error.message, code: error.code, ...(error.uuid ? { uuid: error.uuid } : {}) });
            }
            console.error('Model editor commit failed', (error as any)?.code || 'database error');
            res.status(500).json({ error: 'Internal server error' });
        }
    };
}
