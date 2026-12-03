import {test} from 'node:test';
import assert from 'node:assert/strict';
import {resolveDatabaseSettings} from './databaseSettings';

test('a database can be configured from environment and an explicit host without a connection file', () => {
    const config = resolveDatabaseSettings({DB_USER:'map', DB_PASSWORD:'provided', DB_TRUST_SERVER_CERTIFICATE:'true'},
        {server:'sql.test', name:'MapLocal'});
    assert.equal(config?.server, 'sql.test');
    assert.equal(config?.database, 'MapLocal');
    assert.equal(config?.user, 'map');
    assert.equal(config?.password, 'provided');
    assert.equal(config?.options?.trustServerCertificate, true);
});

test('an absent DB configuration supplies no account and Portal never takes its DB from the map settings', () => {
    assert.equal(resolveDatabaseSettings({}), null);
    const portal = resolveDatabaseSettings({PORTAL_ISOLATED_DB_CONFIG:'1', DB_SERVER:'portal.test', DB_NAME:'Portal',
        DB_USER:'portal', DB_PASSWORD:'provided'}, {server:'map.test',name:'Map'});
    assert.equal(portal?.server, 'portal.test');
    assert.equal(portal?.database, 'Portal');
});


test('the SQL driver parses passwords containing connection-string delimiters', () => {
    const config = resolveDatabaseSettings({
        DB_CONNECTION_STRING:'Server=sql.test;Database=Map;User Id=map;Password="example;value";Encrypt=true;'
    });
    assert.equal(config?.password, 'example;value');
    assert.equal(config?.options?.encrypt, true);
});
