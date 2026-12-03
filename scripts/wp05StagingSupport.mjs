// No import of db.ts/server.ts and no startup jobs. Credentials never printed.
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {readDatabaseEnvironment} from '../config/appsettings.cjs';
const require=createRequire(import.meta.url);
export const sql=require('mssql');
export async function connectStaging(driver=sql) {
  if(process.env.PORTAL_SCHEMA_REHEARSAL_TEST!=='1')throw Error('Dedicated schema rehearsal opt-in required');
  const config=readDatabaseEnvironment(fileURLToPath(new URL('../',import.meta.url)));
  const pool=await new driver.ConnectionPool({server:config.DB_SERVER,user:config.DB_USER,password:config.DB_PASSWORD,
    database:'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL',options:{encrypt:true,trustServerCertificate:true},
    connectionTimeout:15000,requestTimeout:90000,pool:{max:12,min:0,idleTimeoutMillis:30000}}).connect();
  const row=(await pool.request().query("SELECT DB_NAME() AS db,DB_ID() AS id,DB_ID(N'MappedIn3DModels') AS sourceId")).recordset[0];
  if(row.db!=='MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL'||row.id===row.sourceId) {await pool.close();throw Error('STAGING_ONLY');}
  const marker=(await pool.request().query("SELECT CONVERT(varchar(36),DeploymentId) AS id FROM dbo.DeploymentIdentity WHERE SingletonId=1 AND Environment=N'rehearsal'")).recordset[0];
  if(!marker?.id){await pool.close();throw Error('Rehearsal marker missing');}
  process.env.PORTAL_SCHEMA_REHEARSAL_ID=marker.id;
  const {activateOperationalDatabase}=createRequire(new URL('../backend/package.json',import.meta.url))('./dist/portalV3/databasePolicy.js');
  await activateOperationalDatabase(pool,marker.id,'schema-rehearsal');
  return pool;
}
export async function protectedFingerprint(pool) {
  const tables=['AreaList','AreaInformation','AreaCategory','Categories','SubCategories','Translation_Floors',
    'Models3D','KioskDevices','AreaColorOverrides','AreaVisualOverrides','FlightBeltNavigationMap',
    'FlightCheckInCounterNavigationMap','FlightGateNavigationMap','LocationAsset',
    'PortalSourceArtifacts','PortalPlaceRegistry','PortalFloorRegistry','PortalFloorBindingVersions',
    'PortalGeometryBindingVersions','PortalPlaceContentVersions','PortalPlaceClassificationVersions',
    'PortalSourceIdentityConflicts','PortalOccupancyBindings','PortalPhysicalRestrictions'];
  const result={};
  // Names are a fixed allowlist. These statements are SELECT-only, including the source database.
  for(const database of ['MappedIn3DModels','MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL']) {
    result[database]={};
    for(const table of tables) {
      if(database==='MappedIn3DModels'&&table.startsWith('Portal')) continue;
      const map=JSON.parse(readFileSync(new URL('../database/business-schema/table-map.json',import.meta.url)));
      const actual=database==='MappedIn3DModels'?table:map[table]??table;
      const rows=(await pool.request().query(`SELECT * FROM [${database}].[dbo].[${actual}]`)).recordset;
      result[database][table]={count:rows.length,sha256:createHash('sha256').update(JSON.stringify(rows.map(row=>JSON.stringify(row)).sort())).digest('hex')};
    }
  }
  return result;
}
