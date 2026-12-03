
const sql = require('mssql');

for (const key of ['ARCHIVE_DB_SERVER', 'ARCHIVE_DB_USER', 'ARCHIVE_DB_PASSWORD', 'ARCHIVE_DB_NAME']) {
    if (!process.env[key]) throw new Error('Missing archive connection setting: ' + key);
}

const config = {
    user: process.env.ARCHIVE_DB_USER,
    password: process.env.ARCHIVE_DB_PASSWORD,
    server: process.env.ARCHIVE_DB_SERVER,
    port: Number(process.env.ARCHIVE_DB_PORT || 1433),
    database: process.env.ARCHIVE_DB_NAME,
    options: {
        encrypt: false,
        trustServerCertificate: true
    }
};

async function restoreFunc() {
    try {
        let pool = await sql.connect(config);
        console.log('Connected');
        
        const res = await pool.request().query("SELECT definition FROM ACISPDIN.sys.sql_modules WHERE object_id = OBJECT_ID('ACISPDIN.dbo.fn_CalcRemark')");
        let def = res.recordset[0].definition;
        
        // Replace CREATE FUNCTION with CREATE OR ALTER if possible, but let's just drop first
        await pool.request().query("IF OBJECT_ID('fn_CalcRemark', 'FN') IS NOT NULL DROP FUNCTION fn_CalcRemark");
        await pool.request().query(def);
        
        console.log('Function fn_CalcRemark restored.');
        await sql.close();
    } catch (err) {
        console.error('Error:', err);
    }
}

restoreFunc();
