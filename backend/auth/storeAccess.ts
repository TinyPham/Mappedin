import { randomUUID } from 'node:crypto';
import type { Application, Request, RequestHandler } from 'express';
import type sql from 'mssql';
import { exactKeys, ReleaseError, text, uuid } from '../releases/manifest';
import { stagingTransaction } from '../releases/manifestRepository';
import type { AdminUserRecord } from './adminUserRepository';

const actionMasks = { 'place:edit': 1, 'campaign:submit': 2, 'campaign:publish': 4 } as const;
export type StoreAction = keyof typeof actionMasks;
const actions = Object.keys(actionMasks) as StoreAction[];
const allActionsMask = actions.reduce((mask, action) => mask | actionMasks[action], 0);
const actionList = (mask: number) => actions.filter(action => (mask & actionMasks[action]) !== 0);

type Sql = typeof import('mssql');
type Tx = sql.Transaction;
type Group = { id: string; name: string; revision: number; placeIds: string[] };
type Grant = { targetType: 'place' | 'group'; targetId: string; actions: StoreAction[] };
type Scope = { restricted: boolean; revision: number; grants: Grant[] };
type AccountRow = { Id: number; Role: string; PlaceAccessRestricted: boolean; TokenVersion: number };
type GroupRow = { GroupId: string; Name: string; Revision: number; PlaceId: string | null };
type GrantRow = { TargetType: Grant['targetType']; TargetId: string; ActionMask: number };
type GroupInput = Pick<Group, 'name' | 'placeIds'> & { id: string | null; expectedRevision: number };
type ScopeInput = Pick<Scope, 'restricted' | 'grants'> & { expectedRevision: number };
type Actor = Pick<AdminUserRecord, 'id' | 'role' | 'isActive' | 'tokenVersion' | 'mustChangePassword'>;

// Presence in the map allows viewing a place, even when its action set is empty.
// Feature-level permissions are enforced separately by the caller.
export async function readStoreRights(context: Tx, types: Sql, operatorId: number): Promise<Map<string, Set<StoreAction>>> {
    const { recordset } = await context.request().input('operatorId', types.Int, operatorId)
        .query<{ PlaceId: string; ActionMask: number }>(`
            WITH CurrentAccount AS (
                SELECT Id,PlaceAccessRestricted FROM dbo.AdminUsers
                WHERE Id=@operatorId AND IsActive=1 AND Role IN (N'operator',N'admin')
            )
            SELECT p.PlaceId,${allActionsMask} AS ActionMask FROM CurrentAccount a CROSS JOIN dbo.PlaceRegistry p
            WHERE a.PlaceAccessRestricted=0
            UNION ALL
            SELECT g.PlaceId,g.ActionMask FROM CurrentAccount a
            JOIN dbo.StoreAccessPlaceGrants g ON g.AccountId=a.Id WHERE a.PlaceAccessRestricted=1
            UNION ALL
            SELECT m.PlaceId,g.ActionMask FROM CurrentAccount a
            JOIN dbo.StoreAccessGroupGrants g ON g.AccountId=a.Id
            JOIN dbo.StoreGroupMembers m ON m.GroupId=g.GroupId WHERE a.PlaceAccessRestricted=1;`);
    const rights = new Map<string, Set<StoreAction>>();
    for (const row of recordset) {
        const id = row.PlaceId.toLowerCase();
        const allowed = rights.get(id) ?? new Set<StoreAction>();
        for (const action of actionList(row.ActionMask)) allowed.add(action);
        rights.set(id, allowed);
    }
    return rights;
}

const invalid = (message: string) => new ReleaseError(400, 'INVALID_INPUT', message);
const missing = (message: string) => new ReleaseError(404, 'NOT_FOUND', message);
const conflict = () => new ReleaseError(409, 'REVISION_CONFLICT', 'Store access changed. Reload and retry.');
const adminRequired = () => new ReleaseError(403, 'DATABASE_ADMIN_REQUIRED', 'Database administrator required.');

function isRevision(value: unknown, minimum = 1): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= minimum && value <= 2147483647;
}

function accountId(value: string): number {
    const id = /^[1-9][0-9]*$/.test(value) ? Number(value) : NaN;
    if (!isRevision(id)) throw invalid('Invalid account id.');
    return id;
}

function groupInput(body: any): GroupInput {
    exactKeys(body, ['id', 'expectedRevision', 'name', 'placeIds']);
    const id = body.id == null ? null : uuid(body.id);
    const { expectedRevision } = body;
    if (id === null ? expectedRevision !== 0 : !isRevision(expectedRevision)) {
        throw invalid('Invalid expected group revision.');
    }
    const name = text(body.name, 120, 'group name');
    if (/[\x00-\x1f\x7f]/.test(name)) throw invalid('Invalid group name.');
    if (!Array.isArray(body.placeIds) || body.placeIds.length > 1000) throw invalid('Invalid place ids.');
    const placeIds = body.placeIds.map(uuid).sort();
    if (new Set(placeIds).size !== placeIds.length) throw invalid('Duplicate place ids.');
    return { id, expectedRevision, name, placeIds };
}

function orderedGrants(grants: Grant[]): Grant[] {
    return grants.sort((a, b) => a.targetType.localeCompare(b.targetType) || a.targetId.localeCompare(b.targetId));
}

function scopeInput(body: any): ScopeInput {
    exactKeys(body, ['restricted', 'expectedRevision', 'grants']);
    const { restricted, expectedRevision, grants: rawGrants } = body;
    if (typeof restricted !== 'boolean' || !isRevision(expectedRevision) || !Array.isArray(rawGrants) || rawGrants.length > 1000) {
        throw invalid('Invalid account store access.');
    }
    const targets = new Set<string>();
    const grants = rawGrants.map((grant): Grant => {
        exactKeys(grant, ['targetType', 'targetId', 'actions']);
        const { targetType, actions: rawActions } = grant;
        if (targetType !== 'place' && targetType !== 'group') throw invalid('Invalid grant target type.');
        const targetId = uuid(grant.targetId);
        if (!Array.isArray(rawActions) || rawActions.length > actions.length ||
            rawActions.some(action => !actions.includes(action)) || new Set(rawActions).size !== rawActions.length) {
            throw invalid('Invalid grant actions.');
        }
        const key = `${targetType}:${targetId}`;
        if (targets.has(key)) throw invalid('Duplicate grant target.');
        targets.add(key);
        return { targetType, targetId, actions: actions.filter(action => rawActions.includes(action)) };
    });
    return { restricted, expectedRevision, grants: orderedGrants(grants) };
}

function collectGroups(rows: GroupRow[]): Group[] {
    const groups = new Map<string, Group>();
    for (const row of rows) {
        const id = row.GroupId.toLowerCase();
        const group = groups.get(id) ?? { id, name: row.Name, revision: row.Revision, placeIds: [] };
        if (row.PlaceId) group.placeIds.push(row.PlaceId.toLowerCase());
        groups.set(id, group);
    }
    return [...groups.values()].map(group => ({ ...group, placeIds: group.placeIds.sort() }));
}

const groupSelect = `SELECT g.GroupId,g.Name,g.Revision,m.PlaceId FROM dbo.StoreGroups g
    LEFT JOIN dbo.StoreGroupMembers m ON m.GroupId=g.GroupId`;

async function catalog(tx: Tx) {
    const { recordset: places } = await tx.request().query<{ PlaceId: string; Name: string }>(`
        SELECT p.PlaceId,COALESCE(NULLIF(LTRIM(RTRIM(a.VN)),N''),NULLIF(LTRIM(RTRIM(a.Name)),N''),
            NULLIF(LTRIM(RTRIM(a.EN)),N''),LOWER(CONVERT(nvarchar(36),p.PlaceId))) AS Name
        FROM dbo.PlaceRegistry p LEFT JOIN dbo.AreaList a ON a.AreaListID=p.LegacyAreaListID
        ORDER BY Name,p.PlaceId;`);
    const { recordset: groupRows } = await tx.request().query<GroupRow>(`${groupSelect} ORDER BY g.Name,g.GroupId;`);
    return { places: places.map(row => ({ id: row.PlaceId.toLowerCase(), name: row.Name })), groups: collectGroups(groupRows) };
}

async function scope(tx: Tx, types: Sql, id: number, write = false): Promise<Scope> {
    const { recordset: [row] } = await tx.request().input('accountId', types.Int, id).query<AccountRow>(`
        SELECT Id, Role, PlaceAccessRestricted, TokenVersion FROM dbo.AdminUsers ${write ? 'WITH (UPDLOCK)' : ''}
        WHERE Id=@accountId;`);
    if (!row) throw missing('Account not found.');
    if (row.Role !== 'operator') throw new ReleaseError(403, 'OPERATOR_REQUIRED', 'Store access applies to operator accounts.');
    const { recordset: grants } = await tx.request().input('accountId', types.Int, id).query<GrantRow>(`
        SELECT PlaceId AS TargetId,'place' AS TargetType,ActionMask FROM dbo.StoreAccessPlaceGrants WHERE AccountId=@accountId
        UNION ALL
        SELECT GroupId AS TargetId,'group' AS TargetType,ActionMask FROM dbo.StoreAccessGroupGrants WHERE AccountId=@accountId;`);
    return { restricted: row.PlaceAccessRestricted, revision: row.TokenVersion, grants: orderedGrants(grants.map(grant => ({
        targetType: grant.TargetType, targetId: grant.TargetId.toLowerCase(), actions: actionList(grant.ActionMask)
    }))) };
}

async function audit(tx: Tx, types: Sql, actor: number, target: { accountId: number } | { groupId: string },
    before: Scope | Group | null, after: Scope | Group) {
    await tx.request().input('actorId', types.Int, actor)
        .input('accountId', types.Int, 'accountId' in target ? target.accountId : null)
        .input('groupId', types.UniqueIdentifier, 'groupId' in target ? target.groupId : null)
        .input('beforeJson', types.NVarChar(types.MAX), before === null ? null : JSON.stringify(before))
        .input('afterJson', types.NVarChar(types.MAX), JSON.stringify(after))
        .query(`INSERT dbo.StoreAccessAudit(ActorId,AccountId,GroupId,BeforeJson,AfterJson)
            VALUES(@actorId,@accountId,@groupId,@beforeJson,@afterJson);`);
}

async function saveGroup(tx: Tx, types: Sql, actor: number, input: GroupInput): Promise<Group> {
    const id = input.id ?? randomUUID();
    let before: Group | null = null;
    if (input.id !== null) {
        const { recordset } = await tx.request().input('groupId', types.UniqueIdentifier, id)
            .query<GroupRow>(`${groupSelect} WHERE g.GroupId=@groupId;`);
        before = collectGroups(recordset)[0];
        if (!before) throw missing('Group not found.');
        if (before.revision !== input.expectedRevision) throw conflict();
    }
    const placeIdsJson = JSON.stringify(input.placeIds);
    const membershipChanged = placeIdsJson !== JSON.stringify(before?.placeIds ?? []);
    if (before && before.name === input.name && !membershipChanged) return before;

    if (membershipChanged) {
        const { recordset: [target] } = await tx.request().input('placeIds', types.NVarChar(types.MAX), placeIdsJson)
            .query<{ MissingTarget: boolean }>(`
                SELECT CAST(CASE WHEN EXISTS (SELECT 1 FROM OPENJSON(@placeIds) ids
                    LEFT JOIN dbo.PlaceRegistry p ON p.PlaceId=CONVERT(uniqueidentifier,ids.value)
                    WHERE p.PlaceId IS NULL) THEN 1 ELSE 0 END AS bit) AS MissingTarget;`);
        if (target.MissingTarget) throw invalid('Group includes an unknown place.');
    }

    const request = tx.request().input('groupId', types.UniqueIdentifier, id).input('name', types.NVarChar(120), input.name);
    const { recordset: [result] } = before
        ? await request.input('expectedRevision', types.Int, input.expectedRevision).query<{ Revision: number }>(`
            UPDATE dbo.StoreGroups SET Name=@name,Revision=Revision+1,UpdatedAt=SYSUTCDATETIME()
            OUTPUT inserted.Revision WHERE GroupId=@groupId AND Revision=@expectedRevision;`)
        : await request.query<{ Revision: number }>(`
            INSERT dbo.StoreGroups(GroupId,Name,Revision) OUTPUT inserted.Revision VALUES(@groupId,@name,1);`);
    if (!result) throw conflict();

    if (membershipChanged) {
        await tx.request().input('groupId', types.UniqueIdentifier, id).input('placeIds', types.NVarChar(types.MAX), placeIdsJson)
            .query(`DELETE FROM dbo.StoreGroupMembers WHERE GroupId=@groupId;
                INSERT dbo.StoreGroupMembers(GroupId,PlaceId)
                SELECT @groupId,CONVERT(uniqueidentifier,value) FROM OPENJSON(@placeIds);`);
        if (before) {
            await tx.request().input('groupId', types.UniqueIdentifier, id).query(`
                UPDATE a SET TokenVersion=a.TokenVersion+1,UpdatedAt=SYSUTCDATETIME()
                FROM dbo.AdminUsers a JOIN dbo.StoreAccessGroupGrants g ON g.AccountId=a.Id
                WHERE g.GroupId=@groupId AND a.Role=N'operator' AND a.PlaceAccessRestricted=1;`);
        }
    }
    const after: Group = { id, name: input.name, revision: result.Revision, placeIds: input.placeIds };
    await audit(tx, types, actor, { groupId: id }, before, after);
    return after;
}

const grantTargets = `OPENJSON(@grants) WITH (targetType varchar(5),targetId uniqueidentifier,actionMask tinyint)`;

async function saveScope(tx: Tx, types: Sql, actor: number, id: number, input: ScopeInput): Promise<Scope> {
    const before = await scope(tx, types, id, true);
    if (before.revision !== input.expectedRevision) throw conflict();
    if (before.restricted === input.restricted && JSON.stringify(before.grants) === JSON.stringify(input.grants)) return before;

    const grants = JSON.stringify(input.grants.map(({ targetType, targetId, actions }) => ({
        targetType, targetId, actionMask: actions.reduce((mask, action) => mask | actionMasks[action], 0)
    })));
    if (input.grants.length) {
        const { recordset: [target] } = await tx.request().input('grants', types.NVarChar(types.MAX), grants)
            .query<{ MissingTarget: boolean }>(`
                SELECT CAST(CASE WHEN EXISTS (SELECT 1 FROM ${grantTargets} j
                    LEFT JOIN dbo.PlaceRegistry p ON j.targetType='place' AND p.PlaceId=j.targetId
                    LEFT JOIN dbo.StoreGroups g ON j.targetType='group' AND g.GroupId=j.targetId
                    WHERE p.PlaceId IS NULL AND g.GroupId IS NULL) THEN 1 ELSE 0 END AS bit) AS MissingTarget;`);
        if (target.MissingTarget) throw invalid('Grant includes an unknown target.');
    }

    const { recordset: [updated] } = await tx.request().input('accountId', types.Int, id)
        .input('expectedRevision', types.Int, input.expectedRevision).input('restricted', types.Bit, input.restricted)
        .query<{ TokenVersion: number }>(`
            UPDATE dbo.AdminUsers SET PlaceAccessRestricted=@restricted,TokenVersion=TokenVersion+1,UpdatedAt=SYSUTCDATETIME()
            OUTPUT inserted.TokenVersion WHERE Id=@accountId AND Role=N'operator' AND TokenVersion=@expectedRevision;`);
    if (!updated) throw conflict();
    await tx.request().input('accountId', types.Int, id).input('grants', types.NVarChar(types.MAX), grants).query(`
        DELETE FROM dbo.StoreAccessPlaceGrants WHERE AccountId=@accountId;
        DELETE FROM dbo.StoreAccessGroupGrants WHERE AccountId=@accountId;
        INSERT dbo.StoreAccessPlaceGrants(AccountId,PlaceId,ActionMask)
        SELECT @accountId,targetId,actionMask FROM ${grantTargets} WHERE targetType='place';
        INSERT dbo.StoreAccessGroupGrants(AccountId,GroupId,ActionMask)
        SELECT @accountId,targetId,actionMask FROM ${grantTargets} WHERE targetType='group';`);
    const after: Scope = { restricted: input.restricted, revision: updated.TokenVersion, grants: input.grants };
    await audit(tx, types, actor, { accountId: id }, before, after);
    return after;
}

function requireActor(req: Request, write: boolean): Actor {
    const { adminAuthMode, adminAccount } = req as Request & { adminAuthMode?: string; adminAccount?: Actor };
    if (adminAuthMode !== 'database' || adminAccount?.role !== 'admin' || !adminAccount.isActive ||
        adminAccount.mustChangePassword || !isRevision(adminAccount.id) || !isRevision(adminAccount.tokenVersion)) {
        throw adminRequired();
    }
    if (write) {
        const site = req.get('sec-fetch-site');
        const origin = req.get('origin');
        if ((site && site !== 'same-origin' && site !== 'none') || !origin || origin !== `${req.protocol}://${req.get('host')}`) {
            throw new ReleaseError(403, 'SAME_ORIGIN_REQUIRED', 'A same-origin Origin header is required.');
        }
    }
    return adminAccount;
}

async function assertCurrentAdmin(tx: Tx, types: Sql, actor: Actor) {
    const { recordset: [row] } = await tx.request().input('actorId', types.Int, actor.id)
        .input('actorVersion', types.Int, actor.tokenVersion).query(`
            SELECT Id FROM dbo.AdminUsers WHERE Id=@actorId AND Role=N'admin' AND IsActive=1
            AND MustChangePassword=0 AND TokenVersion=@actorVersion;`);
    if (!row) throw adminRequired();
}

export function registerStoreAccessRoutes(app: Pick<Application, 'get' | 'post'>,
    { pool, sql: types, requireAdmin }: { pool: sql.ConnectionPool; sql: Sql; requireAdmin: RequestHandler }) {
    const base = '/api/admin/v3/store-access';
    const handle = (write: boolean, operation: (req: Request, actor: number) => (tx: Tx) => Promise<unknown>): RequestHandler =>
        async (req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            try {
                const actor = requireActor(req, write);
                const work = operation(req, actor.id);
                const result = await stagingTransaction(pool, types, true, async tx => {
                    await assertCurrentAdmin(tx, types, actor);
                    return work(tx);
                }, write);
                res.json(result);
            } catch (error) {
                if (error instanceof ReleaseError) {
                    res.status(error.status).json({ code: error.code, error: error.message });
                } else {
                    const number = error?.number ?? error?.originalError?.info?.number;
                    if (number === 2601 || number === 2627) {
                        res.status(409).json({ code: 'STORE_ACCESS_CONFLICT', error: 'A store access entry already exists.' });
                    } else {
                        console.error('Store access request failed');
                        res.status(503).json({ code: 'STORE_ACCESS_UNAVAILABLE', error: 'Store access service unavailable.' });
                    }
                }
            }
        };
    app.get(`${base}/catalog`, requireAdmin, handle(false, () => catalog));
    app.post(`${base}/groups`, requireAdmin, handle(true, (req, actor) => {
        const input = groupInput(req.body);
        return tx => saveGroup(tx, types, actor, input);
    }));
    app.get(`${base}/accounts/:id`, requireAdmin, handle(false, req => {
        const id = accountId(req.params.id);
        return tx => scope(tx, types, id);
    }));
    app.post(`${base}/accounts/:id`, requireAdmin, handle(true, (req, actor) => {
        const id = accountId(req.params.id);
        const input = scopeInput(req.body);
        return tx => saveScope(tx, types, actor, id, input);
    }));
}
