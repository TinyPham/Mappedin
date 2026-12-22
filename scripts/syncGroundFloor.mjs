// node scripts/syncGroundFloor.mjs previews the transaction. Pass --apply to commit.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import sql from 'mssql';
import { readDatabaseEnvironment } from '../config/appsettings.cjs';
import changes from '../src/config/groundFloorIdChanges.json' with { type: 'json' };

const config = readDatabaseEnvironment(fileURLToPath(new URL('../', import.meta.url)));
const apply = process.argv[2] === '--apply';
if (config.DB_NAME !== 'MappedIn3DModels') throw Error('Expected the T1 map database');
const pool = await new sql.ConnectionPool({
  server: config.DB_SERVER, database: config.DB_NAME, user: config.DB_USER, password: config.DB_PASSWORD,
  options: { encrypt: config.DB_ENCRYPT !== 'false', trustServerCertificate: config.DB_TRUST_SERVER_CERTIFICATE === 'true' }
}).connect();
try {
  const result = await pool.request()
    .input('changes', sql.NVarChar(sql.MAX), JSON.stringify(changes))
    .input('apply', sql.Bit, apply)
    .query(readFileSync(new URL('../database/patches/sync_ground_floor.sql', import.meta.url), 'utf8'));
  console.log(config.DB_SERVER, config.DB_NAME, apply ? 'Committed' : 'Preview rolled back', result.recordset);
} finally {
  await pool.close();
}
