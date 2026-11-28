import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const builder = fileURLToPath(new URL('../database/business-schema/build-account-permission-audit-migration.mjs', import.meta.url));
const identity = '8f53c82d-c4c2-47b6-8429-3d5196950262';
const generate = (...args) => spawnSync(process.execPath, [builder, ...args], { encoding: 'utf8' });

for (const [mode, database, environment] of [
    ['--schema-rehearsal', 'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL', 'rehearsal'],
    ['--production-rehearsal', 'MappedIn3DModels_PORTAL_PRODUCTION_REHEARSAL', 'production'],
    ['--production', 'MappedIn3DModels', 'production']
]) {
    test(`permission audit migration pins ${mode} to its reviewed database and deployment identity`, () => {
        const result = generate(mode, identity);
        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stdout.includes(`DB_NAME() COLLATE Latin1_General_100_BIN2 <> N'${database}'`));
        assert.ok(result.stdout.includes(`Environment=N'${environment}'`));
        assert.ok(result.stdout.includes(`DeploymentId=CONVERT(uniqueidentifier,'${identity}')`));
        assert.ok(result.stdout.indexOf('Deployment identity mismatch') < result.stdout.indexOf('CREATE TABLE'));
    });
}

test('permission audit migration rejects invalid argument lists before emitting SQL', () => {
    for (const args of [[], ['--unknown', identity], ['--production'], ['--production', identity + "'"],
        ['--production', identity, 'extra'], ['toString', identity]]) {
        const result = generate(...args);
        assert.notEqual(result.status, 0);
        assert.equal(result.stdout, '');
        assert.match(result.stderr, /Usage: node build-account-permission-audit-migration\.mjs/);
    }
});

test('permission audit migration emits guarded, transactional schema-only changes', () => {
    const result = generate('--schema-rehearsal', identity);
    assert.equal(result.status, 0, result.stderr);
    const sql = result.stdout;
    assert.match(sql, /SET XACT_ABORT ON/);
    assert.match(sql, /CK_AdminUsers_Permissions[\s\S]*is_not_trusted=0/);
    assert.match(sql, /BEGIN TRANSACTION[\s\S]*sp_getapplock[\s\S]*IF OBJECT_ID\(N'dbo\.AdminUserPermissionAudit',N'U'\) IS NULL[\s\S]*CREATE TABLE dbo\.AdminUserPermissionAudit/);
    assert.match(sql, /OccurredAt datetime2\(7\) NOT NULL[\s\S]*DEFAULT \(SYSUTCDATETIME\(\)\)/);
    assert.match(sql, /ISJSON\(BeforePermissionsJson\)=1/);
    assert.match(sql, /ISJSON\(AfterPermissionsJson\)=1/);
    assert.match(sql, /ON dbo\.AdminUserPermissionAudit\(TargetId, Id DESC\)/);
    assert.match(sql, /COMMIT TRANSACTION[\s\S]*ROLLBACK TRANSACTION/);
    assert.doesNotMatch(sql, /PasswordHash|\b(?:INSERT INTO|UPDATE|DELETE FROM|ALTER TABLE)\s+dbo\.AdminUsers/i);
});
