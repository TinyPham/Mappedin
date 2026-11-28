import type sql from 'mssql';

export const STAGING_DATABASE = 'MappedIn3DModels_STG';
export const OPERATIONAL_DATABASE = 'MappedIn3DModels_PORTAL';
export const PRODUCTION_DATABASE = 'MappedIn3DModels';
export const REHEARSAL_DATABASE = 'MappedIn3DModels_PORTAL_REHEARSAL';
export const SCHEMA_REHEARSAL_DATABASE = 'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL';
export type OperationalTarget = 'independent' | 'production' | 'rehearsal' | 'schema-rehearsal';
const targets = {
    independent: {database: OPERATIONAL_DATABASE, environment: 'operational'},
    production: {database: PRODUCTION_DATABASE, environment: 'production'},
    rehearsal: {database: REHEARSAL_DATABASE, environment: 'rehearsal'},
    'schema-rehearsal': {database: SCHEMA_REHEARSAL_DATABASE, environment: 'rehearsal'},
} as const;
type Context = sql.ConnectionPool | sql.Transaction;
type DatabaseIdentity = {db: string; id: number; sourceId: number | null; stagingId?: number | null};
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createPortalDatabasePolicy(operationalIdentity?: string, target: OperationalTarget = 'independent') {
    if (!Object.prototype.hasOwnProperty.call(targets, target) || (target !== 'independent' && !operationalIdentity)) {
        throw new Error('Explicit deployment identity and valid target required');
    }
    const spec = targets[target];
    if (operationalIdentity !== undefined && !uuidPattern.test(operationalIdentity)) {
        throw new Error('A valid operational deployment identity is required');
    }
    return {
        async permits(context: Context, row: DatabaseIdentity | undefined): Promise<boolean> {
            if (!row || !Number.isInteger(row.id) || row.id <= 0) return false;
            if (operationalIdentity === undefined) return row.db === STAGING_DATABASE && row.id !== row.sourceId;
            if (row.db !== spec.database || row.stagingId === undefined || row.id === row.stagingId) return false;
            if (target === 'production' ? row.id !== row.sourceId : row.id === row.sourceId) return false;
            // Check the marker on the same connection as the protected operation.
            try {
                const {recordset} = await context.request().query<{identity: string}>(
                    `SELECT CONVERT(varchar(36), DeploymentId) AS [identity] FROM dbo.DeploymentIdentity WHERE SingletonId=1 AND Environment=N'${spec.environment}'`);
                return recordset.length === 1 && recordset[0].identity?.toLowerCase() === operationalIdentity.toLowerCase();
            } catch { return false; }
        }
    };
}

let activePolicy = createPortalDatabasePolicy();
let operationalActivated = false;

export async function activateOperationalDatabase(pool: sql.ConnectionPool, identity: string, target: OperationalTarget = 'independent') {
    if (operationalActivated) throw new Error('Operational database policy is already active');
    const policy = createPortalDatabasePolicy(identity, target);
    const {recordset} = await pool.request().query<DatabaseIdentity>(
        "SELECT DB_NAME() AS db,DB_ID() AS id,DB_ID(N'MappedIn3DModels') AS sourceId,DB_ID(N'MappedIn3DModels_STG') AS stagingId");
    if (!(await policy.permits(pool, recordset[0]))) throw new Error('Portal deployment database identity mismatch');
    activePolicy = policy;
    operationalActivated = true;
}

export function permitsPortalDatabase(context: Context, row: DatabaseIdentity | undefined) {
    return activePolicy.permits(context, row);
}

export function portalDatabaseIdentityQuery() {
    const common = "SELECT DB_NAME() AS db,DB_ID() AS id,DB_ID(N'MappedIn3DModels') AS sourceId";
    return operationalActivated ? common + ",DB_ID(N'MappedIn3DModels_STG') AS stagingId" : common;
}
