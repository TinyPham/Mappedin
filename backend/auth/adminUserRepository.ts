import { getDbConnection, sql } from '../db';
import { validatePermissions } from './portalPermissions';

export type AdminUserRecord = {
    id: number;
    username: string;
    passwordHash: string;
    role: string;
    placeRestricted?: boolean;
    permissions: string[] | null;
    isActive: boolean;
    tokenVersion: number;
    mustChangePassword: boolean;
    failedLoginAttempts: number;
    lockoutEnd: Date | null;
    lastLoginAt: Date | null;
    passwordChangedAt: Date | null;
    createdAt: Date | null;
    updatedAt: Date | null;
};

export const MAX_PERMISSION_HISTORY_LIMIT = 100;
type PermissionAuditEvent = 'initial' | 'change';
type PermissionAuditRow = {
    Id: number;
    ActorId: number;
    TargetId: number;
    EventType: PermissionAuditEvent;
    OccurredAt: Date;
    BeforePermissionsJson: string;
    AfterPermissionsJson: string;
};

type SqlTypes = {
    Int: unknown;
    NVarChar: (length: number) => unknown;
};

type RepositoryDependencies = {
    getDbConnection: () => Promise<any>;
    sql: SqlTypes;
};

export class AdminUserStoreUnavailableError extends Error {
    constructor(message = 'Admin user database is currently unavailable') {
        super(message);
        this.name = 'AdminUserStoreUnavailableError';
    }
}

function readOperatorPermissions(json: unknown): string[] {
    if (typeof json !== 'string') return [];
    try {
        return validatePermissions(JSON.parse(json));
    } catch {
        return [];
    }
}

function readPermissions(row: any): string[] | null {
    if (row.Role === 'admin') return null;
    return row.Role === 'operator' ? readOperatorPermissions(row.PermissionsJson) : [];
}

function auditPermissions(permissions: string[]): string {
    return JSON.stringify([...permissions].sort());
}

function readAuditPermissions(json: string): string[] {
    // Historical grants can outlive entries in the current permission catalog.
    const permissions: unknown = JSON.parse(json);
    if (!Array.isArray(permissions) || permissions.some(permission => typeof permission !== 'string')) {
        throw new Error('Invalid stored permission history');
    }
    return permissions;
}

function mapRow(row: any): AdminUserRecord | null {
    if (!row) return null;
    return {
        id: Number(row.Id),
        username: String(row.Username),
        passwordHash: String(row.PasswordHash),
        role: String(row.Role ?? ''),
        ...(row.PlaceAccessRestricted ? { placeRestricted: true } : {}),
        permissions: readPermissions(row),
        isActive: Boolean(row.IsActive),
        tokenVersion: Number(row.TokenVersion ?? 1),
        mustChangePassword: Boolean(row.MustChangePassword),
        failedLoginAttempts: Number(row.FailedLoginAttempts ?? 0),
        lockoutEnd: row.LockoutEnd ?? null,
        lastLoginAt: row.LastLoginAt ?? null,
        passwordChangedAt: row.PasswordChangedAt ?? null,
        createdAt: row.CreatedAt ?? null,
        updatedAt: row.UpdatedAt ?? null
    };
}

// Wildcard reads/outputs accommodate the original schema without PermissionsJson.
// Only the explicitly mapped record fields are used by application code.
const SELECT_COLUMNS = '*';
const OUTPUT_COLUMNS = 'INSERTED.*';
export function createAdminUserRepository(dependencies: RepositoryDependencies) {
    async function withStore<T>(operation: (db: any) => Promise<T>): Promise<T> {
        try {
            const db = await dependencies.getDbConnection();
            if (!db) throw new AdminUserStoreUnavailableError();
            return await operation(db);
        } catch (error: any) {
            if (error instanceof AdminUserStoreUnavailableError) throw error;
            if (error?.name === 'ConnectionError' || ['ECONNCLOSED', 'ENOTOPEN', 'ESOCKET', 'ETIMEOUT', 'ELOGIN'].includes(error?.code)) {
                throw new AdminUserStoreUnavailableError();
            }
            throw error;
        }
    }

    function query(operation: (request: any) => Promise<any>) {
        return withStore(db => operation(db.request()));
    }

    function accountWrite<T>(operation: (transaction: any) => Promise<T>): Promise<T> {
        return withStore(async db => {
            const transaction = db.transaction();
            await transaction.begin();
            try {
                const result = await operation(transaction);
                await transaction.commit();
                return result;
            } catch (error) {
                await transaction.rollback().catch(() => {});
                throw error;
            }
        });
    }

    function insertPermissionAudit(request: any, actorId: number, targetId: number,
        eventType: PermissionAuditEvent, before: string, after: string) {
        return request
            .input('ActorId', dependencies.sql.Int, actorId)
            .input('TargetId', dependencies.sql.Int, targetId)
            .input('EventType', dependencies.sql.NVarChar(7), eventType)
            .input('BeforePermissionsJson', dependencies.sql.NVarChar(4000), before)
            .input('AfterPermissionsJson', dependencies.sql.NVarChar(4000), after)
            .query(`
                INSERT INTO dbo.AdminUserPermissionAudit
                    (ActorId, TargetId, EventType, BeforePermissionsJson, AfterPermissionsJson)
                VALUES (@ActorId, @TargetId, @EventType, @BeforePermissionsJson, @AfterPermissionsJson);
            `);
    }

    return {
        async isAvailable(): Promise<boolean> {
            const result = await query((req) => req.query(`
                SELECT CASE WHEN OBJECT_ID(N'dbo.AdminUsers', N'U') IS NULL THEN 0 ELSE 1 END AS IsAvailable;
            `));
            return Boolean(result.recordset?.[0]?.IsAvailable);
        },

        async ensureLegacyBootstrap(username: string, passwordHash: string): Promise<boolean> {
            if (!username || !passwordHash) return false;
            const result = await query((req) => req
                .input('Username', dependencies.sql.NVarChar(100), username)
                .input('PasswordHash', dependencies.sql.NVarChar(500), passwordHash)
                .query(`
                    IF NOT EXISTS (SELECT 1 FROM dbo.AdminUsers)
                    BEGIN
                        INSERT INTO dbo.AdminUsers
                            (Username, PasswordHash, Role, IsActive, TokenVersion, MustChangePassword,
                             FailedLoginAttempts, CreatedAt, UpdatedAt)
                        VALUES
                            (@Username, @PasswordHash, N'admin', 1, 1, 0, 0, SYSUTCDATETIME(), SYSUTCDATETIME());
                        SELECT CAST(1 AS bit) AS BootstrapInserted;
                    END
                    ELSE
                        SELECT CAST(0 AS bit) AS BootstrapInserted;
                `));
            return Boolean(result.recordset?.[0]?.BootstrapInserted);
        },

        async getByUsername(username: string): Promise<AdminUserRecord | null> {
            const result = await query((req) => req
                .input('Username', dependencies.sql.NVarChar(100), username)
                .query(`SELECT TOP 1 ${SELECT_COLUMNS} FROM dbo.AdminUsers WHERE Username = @Username;`));
            return mapRow(result.recordset?.[0]);
        },

        async getById(id: number): Promise<AdminUserRecord | null> {
            const result = await query((req) => req
                .input('Id', dependencies.sql.Int, id)
                .query(`SELECT TOP 1 ${SELECT_COLUMNS} FROM dbo.AdminUsers WHERE Id = @Id;`));
            return mapRow(result.recordset?.[0]);
        },

        async recordLoginFailure(id: number, maxAttempts: number, lockoutMinutes: number): Promise<AdminUserRecord | null> {
            const result = await query((req) => req
                .input('Id', dependencies.sql.Int, id)
                .input('MaxAttempts', dependencies.sql.Int, maxAttempts)
                .input('LockoutMinutes', dependencies.sql.Int, lockoutMinutes)
                .query(`
                    UPDATE dbo.AdminUsers
                    SET FailedLoginAttempts = FailedLoginAttempts + 1,
                        LockoutEnd = CASE
                            WHEN FailedLoginAttempts + 1 >= @MaxAttempts
                                THEN DATEADD(MINUTE, @LockoutMinutes, SYSUTCDATETIME())
                            ELSE LockoutEnd
                        END,
                        UpdatedAt = SYSUTCDATETIME()
                    OUTPUT ${OUTPUT_COLUMNS}
                    WHERE Id = @Id;
                `));
            return mapRow(result.recordset?.[0]);
        },

        async recordLoginSuccess(id: number, expectedVersion?: number): Promise<AdminUserRecord | null> {
            const result = await query((req) => req
                .input('Id', dependencies.sql.Int, id)
                .input('ExpectedVersion', dependencies.sql.Int, expectedVersion ?? null)
                .query(`
                    UPDATE dbo.AdminUsers
                    SET FailedLoginAttempts = 0,
                        LockoutEnd = NULL,
                        LastLoginAt = SYSUTCDATETIME(),
                        UpdatedAt = SYSUTCDATETIME()
                    OUTPUT ${OUTPUT_COLUMNS}
                    WHERE Id = @Id AND IsActive = 1 AND (@ExpectedVersion IS NULL OR TokenVersion = @ExpectedVersion);
                `));
            return mapRow(result.recordset?.[0]);
        },

        async listUsers(): Promise<AdminUserRecord[]> {
            const result = await query(req => req.query(
                `SELECT ${SELECT_COLUMNS} FROM dbo.AdminUsers ORDER BY Username, Id;`
            ));
            return (result.recordset ?? []).map(mapRow).filter(Boolean);
        },

        async listPermissionHistory(targetId: number, limit: number, beforeId?: number) {
            if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PERMISSION_HISTORY_LIMIT) {
                throw new RangeError('Invalid permission history limit');
            }
            const result = await query(req => req
                .input('TargetId', dependencies.sql.Int, targetId)
                .input('Take', dependencies.sql.Int, limit + 1)
                .input('BeforeId', dependencies.sql.Int, beforeId ?? null)
                .query(`
                    SELECT TOP (@Take) Id, ActorId, TargetId, EventType, OccurredAt,
                        BeforePermissionsJson, AfterPermissionsJson
                    FROM dbo.AdminUserPermissionAudit
                    WHERE TargetId = @TargetId ${beforeId === undefined ? '' : 'AND Id < @BeforeId'}
                    ORDER BY Id DESC;
                `));
            const rows: PermissionAuditRow[] = result.recordset ?? [];
            const items = rows.slice(0, limit).map(row => ({
                id: row.Id,
                actorId: row.ActorId,
                targetId: row.TargetId,
                eventType: row.EventType,
                occurredAt: row.OccurredAt,
                beforePermissions: readAuditPermissions(row.BeforePermissionsJson),
                afterPermissions: readAuditPermissions(row.AfterPermissionsJson)
            }));
            return { items, nextBeforeId: rows.length > limit ? items[limit - 1].id : null };
        },

        async createOperator(username: string, passwordHash: string, permissions: string[], actorId: number, placeRestricted = false): Promise<AdminUserRecord | null> {
            const grants = validatePermissions(permissions);
            return accountWrite(async transaction => {
                const result = await transaction.request()
                    .input('Username', dependencies.sql.NVarChar(100), username)
                    .input('PasswordHash', dependencies.sql.NVarChar(500), passwordHash)
                    .input('PermissionsJson', dependencies.sql.NVarChar(4000), JSON.stringify(grants))
                    .query(`
                        INSERT INTO dbo.AdminUsers
                            (Username, PasswordHash, Role, PermissionsJson, IsActive, TokenVersion, MustChangePassword${placeRestricted ? ', PlaceAccessRestricted' : ''})
                        OUTPUT ${OUTPUT_COLUMNS}
                        VALUES (@Username, @PasswordHash, N'operator', @PermissionsJson, 1, 1, 1${placeRestricted ? ', 1' : ''});
                    `);
                const created = mapRow(result.recordset?.[0]);
                if (!created) throw new Error('Operator creation returned no record');
                await insertPermissionAudit(transaction.request(), actorId, created.id, 'initial', '[]', auditPermissions(grants));
                return created;
            });
        },

        async updateOperator(id: number, expectedVersion: number, permissions: string[], isActive: boolean, actorId: number): Promise<AdminUserRecord | null> {
            const grants = validatePermissions(permissions);
            return accountWrite(async transaction => {
                const result = await transaction.request()
                    .input('Id', dependencies.sql.Int, id)
                    .input('ExpectedVersion', dependencies.sql.Int, expectedVersion)
                    .input('PermissionsJson', dependencies.sql.NVarChar(4000), JSON.stringify(grants))
                    .input('IsActive', dependencies.sql.Int, isActive ? 1 : 0)
                    .query(`
                        UPDATE dbo.AdminUsers
                        SET PermissionsJson = @PermissionsJson, IsActive = @IsActive,
                            TokenVersion = TokenVersion + 1, UpdatedAt = SYSUTCDATETIME()
                        OUTPUT ${OUTPUT_COLUMNS}, DELETED.PermissionsJson AS PreviousPermissionsJson
                        WHERE Id = @Id AND Role = N'operator' AND TokenVersion = @ExpectedVersion;
                    `);
                const row = result.recordset?.[0];
                if (!row) return null;
                const before = auditPermissions(readOperatorPermissions(row.PreviousPermissionsJson));
                const after = auditPermissions(grants);
                if (before !== after) {
                    await insertPermissionAudit(transaction.request(), actorId, id, 'change', before, after);
                }
                return mapRow(row);
            });
        },

        async resetOperatorPassword(id: number, expectedVersion: number, passwordHash: string): Promise<AdminUserRecord | null> {
            const result = await query(req => req
                .input('Id', dependencies.sql.Int, id)
                .input('ExpectedVersion', dependencies.sql.Int, expectedVersion)
                .input('PasswordHash', dependencies.sql.NVarChar(500), passwordHash)
                .query(`
                    UPDATE dbo.AdminUsers
                    SET PasswordHash = @PasswordHash, TokenVersion = TokenVersion + 1,
                        MustChangePassword = 1, FailedLoginAttempts = 0, LockoutEnd = NULL,
                        PasswordChangedAt = SYSUTCDATETIME(), UpdatedAt = SYSUTCDATETIME()
                    OUTPUT ${OUTPUT_COLUMNS}
                    WHERE Id = @Id AND Role = N'operator' AND TokenVersion = @ExpectedVersion;
                `));
            return mapRow(result.recordset?.[0]);
        },

        async changePassword(id: number, passwordHash: string, expectedVersion?: number): Promise<AdminUserRecord | null> {
            const result = await query((req) => req
                .input('Id', dependencies.sql.Int, id)
                .input('ExpectedVersion', dependencies.sql.Int, expectedVersion ?? null)
                .input('PasswordHash', dependencies.sql.NVarChar(500), passwordHash)
                .query(`
                    UPDATE dbo.AdminUsers
                    SET PasswordHash = @PasswordHash,
                        TokenVersion = TokenVersion + 1,
                        MustChangePassword = 0,
                        FailedLoginAttempts = 0,
                        LockoutEnd = NULL,
                        PasswordChangedAt = SYSUTCDATETIME(),
                        UpdatedAt = SYSUTCDATETIME()
                    OUTPUT ${OUTPUT_COLUMNS}
                    WHERE Id = @Id AND IsActive = 1 AND (@ExpectedVersion IS NULL OR TokenVersion = @ExpectedVersion);
                `));
            return mapRow(result.recordset?.[0]);
        }
    };
}

export type AdminUserRepository = ReturnType<typeof createAdminUserRepository>;

const repository = createAdminUserRepository({ getDbConnection, sql });

export const adminUserStoreAvailable = repository.isAvailable;
export const ensureLegacyAdminBootstrap = repository.ensureLegacyBootstrap;
export const getAdminUserByUsername = repository.getByUsername;
export const getAdminUserById = repository.getById;
export const recordAdminLoginFailure = repository.recordLoginFailure;
export const recordAdminLoginSuccess = repository.recordLoginSuccess;
export const changeAdminPassword = repository.changePassword;

export const listAdminUsers = repository.listUsers;
export const listAdminUserPermissionHistory = repository.listPermissionHistory;
export const createOperator = repository.createOperator;
export const updateOperator = repository.updateOperator;
export const resetOperatorPassword = repository.resetOperatorPassword;
