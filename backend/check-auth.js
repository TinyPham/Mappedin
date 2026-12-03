// Read-only diagnostics using the same configuration as the map backend.
require('./dist/config/initializeMapAppSettings');
const {getDbConnection} = require('./dist/db');

async function check() {
    const pool = await getDbConnection();
    if (!pool) {
        process.exitCode = 1;
        return;
    }
    try {
        await pool.request().query('SELECT 1 AS ready');
        console.log('SQL Server connection is ready.');
    } finally {
        await pool.close();
    }
}

check().catch(() => {
    console.error('SQL Server diagnostic failed.');
    process.exitCode = 1;
});
