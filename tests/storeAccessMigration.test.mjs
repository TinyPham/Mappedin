import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const builder = fileURLToPath(new URL('../database/business-schema/build-store-access-migration.mjs', import.meta.url));
const identity = '8f53c82d-c4c2-47b6-8429-3d5196950262';
const generate = (...args) => spawnSync(process.execPath, [builder, ...args], { encoding: 'utf8' });

for (const [flag, database, environment] of [
    ['--schema-rehearsal', 'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL', 'rehearsal'],
    ['--production-rehearsal', 'MappedIn3DModels_PORTAL_PRODUCTION_REHEARSAL', 'production']
]) {
    test(`store access migration pins ${flag} to its database and deployment UUID`, () => {
        const result = generate(flag, identity);
        assert.equal(result.status, 0, result.stderr);
        assert.ok(result.stdout.includes(`DB_NAME() COLLATE Latin1_General_100_BIN2 <> N'${database}'`));
        assert.ok(result.stdout.includes(`Environment COLLATE Latin1_General_100_BIN2=N'${environment}'`));
        assert.ok(result.stdout.includes(`DeploymentId=CONVERT(uniqueidentifier,'${identity}')`));
        assert.match(result.stdout, /Deployment identity mismatch[\s\S]*ALTER TABLE dbo\.AdminUsers/);
    });
}

test('store access migration production target uses the exact production database and deployment environment', () => {
    // Verify the production target configuration without invoking the production mode.
    const source = readFileSync(builder, 'utf8');
    assert.match(source, /\['--production', \{ database: 'MappedIn3DModels', environment: 'production' \}\]/);
    assert.match(source, /targets\.get\(flag\)/);
    assert.match(source, /DB_NAME\(\) COLLATE Latin1_General_100_BIN2 <> N'\$\{target\.database\}'/);
    assert.match(source, /Environment COLLATE Latin1_General_100_BIN2=N'\$\{target\.environment\}'/);
});

test('store access migration emits nothing for missing, malformed or unknown targets', () => {
    for (const args of [[], ['--schema-rehearsal'], ['--schema-rehearsal', identity + "'"],
        ['--schema-rehearsal', identity, 'extra'], ['--unknown', identity], ['constructor', identity]]) {
        const result = generate(...args);
        assert.notEqual(result.status, 0);
        assert.equal(result.stdout, '');
        assert.match(result.stderr, /Usage: node build-store-access-migration\.mjs/);
    }
});

test('store access migration emits transactional DDL with referential constraints', () => {
    const result = generate('--schema-rehearsal', identity);
    assert.equal(result.status, 0, result.stderr);
    const sql = result.stdout;
    assert.match(sql, /BEGIN TRANSACTION[\s\S]*@Resource=N'WP05:site:default',@LockMode=N'Exclusive'/);
    assert.match(sql, /ADD PlaceAccessRestricted bit NOT NULL[\s\S]*DEFAULT \(0\)/);
    assert.match(sql, /CREATE TABLE dbo\.StoreGroups[\s\S]*GroupId uniqueidentifier NOT NULL[\s\S]*Revision int NOT NULL/);
    assert.match(sql, /CREATE TABLE dbo\.StoreGroupMembers[\s\S]*REFERENCES dbo\.StoreGroups\(GroupId\)[\s\S]*REFERENCES dbo\.PlaceRegistry\(PlaceId\)/);
    assert.match(sql, /CREATE TABLE dbo\.StoreAccessPlaceGrants[\s\S]*REFERENCES dbo\.AdminUsers\(Id\)[\s\S]*REFERENCES dbo\.PlaceRegistry\(PlaceId\)/);
    assert.match(sql, /CREATE TABLE dbo\.StoreAccessGroupGrants[\s\S]*REFERENCES dbo\.AdminUsers\(Id\)[\s\S]*REFERENCES dbo\.StoreGroups\(GroupId\)/);
    assert.match(sql, /CREATE TABLE dbo\.StoreAccessAudit[\s\S]*ISJSON\(AfterJson\)=1/);
    assert.match(sql, /COMMIT TRANSACTION[\s\S]*ROLLBACK TRANSACTION/);
    assert.doesNotMatch(sql, /PasswordHash|\bUSE\s+\[/i);
});
