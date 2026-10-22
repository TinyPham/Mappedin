import { getDbConnection, sql } from '../db';

export type AdminUserRecord = {
    id: number;
    username: string;
    passwordHash: string;
    role: string;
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

function mapRow(row: any): AdminUserRecord | null {
    if (!row) return null;
    return {
        id: Number(row.Id),
        username: String(row.Username),
        passwordHash: String(row.PasswordHash),
        role: String(row.Role || 'admin'),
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

const SELECT_COLUMNS = `
    Id, Username, PasswordHash, Role, IsActive, TokenVersion,
    MustChangePassword, FailedLoginAttempts, LockoutEnd, LastLoginAt,
    PasswordChangedAt, CreatedAt, UpdatedAt`;

export function createAdminUserRepository(dependencies: RepositoryDependencies) {
    async function request() {
        const db = await dependencies.getDbConnection();
        if (!db) throw new AdminUserStoreUnavailableError();
        return db.request();
    }

    async function query(operation: (request: any) => Promise<any>) {
        try {
            return await operation(await request());
        } catch (error: any) {
            if (error instanceof AdminUserStoreUnavailableError) throw error;
            if (error?.name === 'ConnectionError' || ['ECONNCLOSED', 'ENOTOPEN', 'ESOCKET', 'ETIMEOUT', 'ELOGIN'].includes(error?.code)) {
                throw new AdminUserStoreUnavailableError();
            }
            throw error;
        }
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
                    OUTPUT ${SELECT_COLUMNS.replace(/\b([A-Za-z][A-Za-z0-9]*)\b/g, 'INSERTED.$1')}
                    WHERE Id = @Id;
                `));
            return mapRow(result.recordset?.[0]);
        },

        async recordLoginSuccess(id: number): Promise<AdminUserRecord | null> {
            const result = await query((req) => req
                .input('Id', dependencies.sql.Int, id)
                .query(`
                    UPDATE dbo.AdminUsers
                    SET FailedLoginAttempts = 0,
                        LockoutEnd = NULL,
                        LastLoginAt = SYSUTCDATETIME(),
                        UpdatedAt = SYSUTCDATETIME()
                    OUTPUT ${SELECT_COLUMNS.replace(/\b([A-Za-z][A-Za-z0-9]*)\b/g, 'INSERTED.$1')}
                    WHERE Id = @Id;
                `));
            return mapRow(result.recordset?.[0]);
        },

        async changePassword(id: number, passwordHash: string): Promise<AdminUserRecord | null> {
            const result = await query((req) => req
                .input('Id', dependencies.sql.Int, id)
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
                    OUTPUT ${SELECT_COLUMNS.replace(/\b([A-Za-z][A-Za-z0-9]*)\b/g, 'INSERTED.$1')}
                    WHERE Id = @Id;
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
