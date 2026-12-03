import {readFileSync} from 'node:fs';
import {ConnectionPool, type config as SqlConfig} from 'mssql';

type DatabaseTarget = {server?: string; name?: string; user?: string; encrypt?: boolean; trustServerCertificate?: boolean};

function parseConnectionString(value: string): SqlConfig {
    try {
        return ConnectionPool.parseConnectionString(value);
    } catch {
        throw new Error('Invalid DB_CONNECTION_STRING');
    }
}

export function resolveDatabaseSettings(env: NodeJS.ProcessEnv, map: DatabaseTarget = {}): SqlConfig | null {
    const isolated = env.PORTAL_ISOLATED_DB_CONFIG === '1';
    const target = isolated ? {} : map;
    const parsed = env.DB_CONNECTION_STRING ? parseConnectionString(env.DB_CONNECTION_STRING) : null;
    const server = target.server ?? (parsed ? parsed.server : env.DB_SERVER);
    const database = target.name ?? (parsed ? parsed.database : env.DB_NAME) ?? 'MappedIn3DModels';
    const user = parsed ? parsed.user : (target.user ?? env.DB_USER);
    const password = parsed ? parsed.password : env.DB_PASSWORD;
    if (!server || !user || !password) return null;

    const portalTls = isolated && env.DB_TLS_CA_FILE
        ? {
            cryptoCredentialsDetails: {ca: readFileSync(env.DB_TLS_CA_FILE)},
            ...(env.DB_TLS_SERVER_NAME ? {serverName: env.DB_TLS_SERVER_NAME} : {})
        }
        : {};

    return {
        ...parsed,
        server, database, user, password,
        options: {
            ...parsed?.options,
            encrypt: target.encrypt ?? (parsed ? (parsed.options?.encrypt ?? false) : env.DB_ENCRYPT !== 'false'),
            trustServerCertificate: target.trustServerCertificate ?? (parsed ? (parsed.options?.trustServerCertificate ?? false)
                : env.DB_TRUST_SERVER_CERTIFICATE === 'true'),
            ...portalTls
        },
        connectionTimeout: parsed?.connectionTimeout ?? 30000,
        requestTimeout: parsed?.requestTimeout ?? 30000
    };
}
