import sql from 'mssql';
import {loadMapEnvironment, mapAppSettings} from './config/mapAppSettings';
import {resolveDatabaseSettings} from './config/databaseSettings';

// Portal sets its deployment-scoped SQL environment before importing db.ts.
if (process.env.PORTAL_ISOLATED_DB_CONFIG !== '1') loadMapEnvironment();
const config = resolveDatabaseSettings(process.env, mapAppSettings.database);


let pool: sql.ConnectionPool | null = null;

export const getDbConnection = async () => {
    // If already connected, return pool
    if (pool && pool.connected) return pool;

    // If configuration is missing, we can't connect
    if (!config) {
        console.warn("⚠️ [DB-ERROR] Database configuration is missing. Environment variables might not be set.");
        return null;
    }

    try {
        const infoMsg = `🔌 [DB-DEBUG] Attempting connection to: ${config.server} (DB: ${config.database})`;
        console.log(infoMsg);

        // Ensure we have a reasonable timeout to prevent hanging the whole node process
        const connectionConfig = {
            ...config,
            connectionTimeout: config.connectionTimeout || 30000,
            requestTimeout: config.requestTimeout || 30000
        };

        pool = await sql.connect(connectionConfig);
        console.log('✅ [DB-SUCCESS] Connected to SQL Server successfully!');
        return pool;
    } catch (err: any) {
        console.error('❌ [DB-FATAL] Connection Failed!');
        console.error(`   Error Code: ${err.code}`);
        console.error(`   Server: ${config.server}`);

        // Reset pool so we can retry on next request
        pool = null;
        return null;
    }
};

export const sqlQuery = async (query: string, params: { name: string, type: any, value: any }[] = []) => {
    const db = await getDbConnection();
    if (!db) {
        throw new Error('Database connection currently unavailable');
    }
    const request = db.request();

    params.forEach(p => {
        request.input(p.name, p.type, p.value);
    });

    return await request.query(query);
};

export { sql };
