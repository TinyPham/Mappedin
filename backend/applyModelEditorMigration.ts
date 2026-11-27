import fs from 'node:fs';
import path from 'node:path';
import { getDbConnection, sql } from './db';

// Run from backend: node -r ts-node/register applyModelEditorMigration.ts --apply
export async function applyModelEditorMigration(db: sql.ConnectionPool) {
    const transaction = new sql.Transaction(db);
    await transaction.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
    try {
        const context = await transaction.request().query('SELECT DB_NAME() AS [name]');
        if (context.recordset[0].name !== 'MappedIn3DModels') throw new Error('Unexpected database; migration refused');
        const lock = await transaction.request().query(`
            DECLARE @result int;
            EXEC @result=sys.sp_getapplock @Resource=N'model-editor-write-v1',
                @LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=10000;
            SELECT @result AS [LockResult];`);
        if (lock.recordset[0].LockResult < 0) throw new Error('Model editor migration lock unavailable');
        const migration = path.resolve(__dirname, '../database/patches/20261112_model_editor.sql');
        const compiledMigration = path.resolve(__dirname, '../../database/patches/20261112_model_editor.sql');
        await transaction.request().batch(fs.readFileSync(fs.existsSync(migration) ? migration : compiledMigration, 'utf8'));
        const verified = await transaction.request().query(`
            SELECT [name] FROM sys.columns WHERE [object_id]=OBJECT_ID(N'dbo.Models3D') AND [name]=N'Revision';
            SELECT [name] FROM sys.tables WHERE [object_id]=OBJECT_ID(N'dbo.ModelEditorOperations');`);
        if (verified.recordsets[0].length !== 1 || verified.recordsets[1].length !== 1) throw new Error('Model editor schema verification failed');
        await transaction.commit();
    } catch (error) { await transaction.rollback().catch(() => {}); throw error; }
}

if (require.main === module) {
    (async () => {
        if (process.argv.length !== 3 || process.argv[2] !== '--apply') throw new Error('Use --apply to apply the additive model editor migration');
        const db = await getDbConnection();
        if (!db) throw new Error('Database unavailable');
        try { await applyModelEditorMigration(db); console.log('Model editor additive migration applied and verified'); }
        finally { await db.close(); }
    })().catch(error => {
        console.error('Model editor migration failed:', error.code || 'configuration/database error');
        process.exitCode = 1;
    });
}
