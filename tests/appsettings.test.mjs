import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readAppSettings, portalEnvironment, readDatabaseEnvironment} from '../config/appsettings.cjs';
import {operationalConfig} from '../scripts/portalOperationalConfig.mjs';
import {readPortalSecrets} from '../config/environment.cjs';

function sample(t, content) {
  const root = mkdtempSync(join(tmpdir(), 'emap-settings-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  if (content !== undefined) writeFileSync(join(root, 'appsettings.json'), '\ufeff' + JSON.stringify(content));
  return root;
}

test('reads one shared appsettings file and ignores the legacy file location', t => {
  const settings = {
    database: {server: 'sql.test', name: 'Map_Test'},
    flights: {source: 'remote', remote: {url: 'https://flights.test/api'}, acis: {database: 'Acis_Test', schema: 'fids'}},
    web: {devPort: 4300, backendPort: 4302},
    portal: {target: 'rehearsal', internalPort: 4310, httpsOrigin: 'https://localhost:4343'}
  };
  const root = sample(t, settings);
  assert.deepEqual(readAppSettings(root, {}), settings);
  assert.deepEqual(readAppSettings(sample(t), {}), {});
  assert.deepEqual(readAppSettings(sample(t, {AppSettings: {Port: 9000}}), {}), {});
  assert.throws(() => readAppSettings(root, {EMAP_APPSETTINGS: 'missing/appsettings.json'}), /EMAP_APPSETTINGS/);
});

test('rejects unsafe or mistyped fields before a service starts', t => {
  for (const [settings, field] of [
    [{database: {name: 'Map_Test', password: 'must be external'}}, /database.password/],
    [{web: {devPort: '3000'}}, /web.devPort/],
    [{portal: {internalPort: 3005}}, /portal.internalPort/],
    [{web: {backendPort: 3100}, portal: {internalPort: 3100}}, /port.*distinct/i],
    [{flights: {acis: {database: 'ACIS] injection'}}}, /flights.acis.database/],
    [{flights: {remote: {url: 'http://upstream.test'}}}, /flights.remote.url/],
    [{portal: {httpsOrigin: 'https://localhost:3443/admin'}}, /portal.httpsOrigin/]
  ]) {
    assert.throws(() => readAppSettings(sample(t, settings), {}), field);
  }
});

test('shared portal options preserve the authenticated runtime and validate the database target', () => {
  const root = resolve('workspace');
  const assetRoot = resolve('rehearsal-assets');
  const env = {
    PORTAL_OPERATIONAL_ENABLED: '1', PORTAL_DB_USER: 'portal-only',
    PORTAL_DB_PASSWORD: 'test-only', PORTAL_DEPLOYMENT_ID: '094e6a9c-7690-4dd4-9077-9a76a3d4d5f7',
    PORTAL_JWT_SECRET: 'test-only-session-signing-length-32', PORTAL_DB_SERVER: 'previous.test',
    PORTAL_HTTPS_ORIGIN: 'https://previous.test', PORTAL_PORT: '3107'
  };
  const settings = {
    database: {server: 'map.test', name: 'RegularMap'},
    portal: {target: 'rehearsal', databaseServer: 'isolated.test', databaseName: 'MappedIn3DModels_PORTAL_REHEARSAL',
      assetRoot, httpsOrigin: 'https://localhost:4343', internalPort: 4310}
  };
  const result = operationalConfig(portalEnvironment(settings, env), root);
  assert.equal(result.database, 'MappedIn3DModels_PORTAL_REHEARSAL');
  assert.equal(result.port, 4310);
  assert.equal(result.environment.DB_SERVER, 'isolated.test');
  assert.equal(portalEnvironment({database:{server:'map.test'}, portal:{internalPort:4310}}, env).PORTAL_DB_SERVER,
    env.PORTAL_DB_SERVER);
  assert.equal(result.environment.DB_PASSWORD, env.PORTAL_DB_PASSWORD);
  assert.equal(result.environment.PORTAL_V3_ENGAGEMENT_FIXTURES, '0');
  assert.throws(() => operationalConfig(portalEnvironment({...settings, portal:{...settings.portal, databaseName:'MappedIn3DModels'}},env),root), /databaseName/);
  assert.equal(portalEnvironment({portal:{sqlTlsServerName:null}}, {PORTAL_DB_TLS_SERVER_NAME:'old.example'}).PORTAL_DB_TLS_SERVER_NAME, '');
});


test('Windows launcher consumes the configured HTTPS and upstream ports', t => {
  const root = sample(t, {portal: {
    internalPort: 4310, httpsOrigin: 'https://localhost:4343',
    certificateThumbprint: 'a'.repeat(40)
  }});
  const cli = fileURLToPath(new URL('../scripts/appSettingsCli.cjs', import.meta.url));
  const profile = join(root, '.env');
  writeFileSync(profile, 'PORTAL_DB_PASSWORD=test-launcher-private\nPORTAL_JWT_SECRET=test-launcher-signing\n');
  const run = spawnSync(process.execPath, [cli, 'portal-startup'], {
    env: {...process.env, EMAP_CONFIG_SOURCE:'', EMAP_ENV_FILE:profile, EMAP_APPSETTINGS: join(root, 'appsettings.json')}, encoding: 'utf8'
  });
  assert.equal(run.status, 0, run.stderr);
  assert.doesNotMatch(run.stdout, /test-launcher-private|test-launcher-signing/);
  assert.deepEqual(JSON.parse(run.stdout), {
    origin: 'https://localhost:4343', externalPort: 4343, internalPort: 4310,
    useConfiguredProxy: true, certificateThumbprint: 'a'.repeat(40), useSharedPortalSettings: true,
    hasSqlPassword: true, hasJwtSecret: true,
    portalEnvironment: {PORTAL_PORT:'4310', PORTAL_HTTPS_ORIGIN:'https://localhost:4343'}
  });
});

test('rejects a shared file stored in the public asset tree', t => {
  const root = sample(t);
  mkdirSync(join(root, 'public'));
  writeFileSync(join(root, 'public', 'appsettings.json'), '{}');
  assert.throws(() => readAppSettings(root, {EMAP_APPSETTINGS: 'public/appsettings.json'}), /served over HTTP/);
});


test('environment mode validates deployable fields and leaves secrets outside shared options', t => {
  const root = sample(t, {database:{server:'disused.test'}, portal:{databaseServer:'old-portal.test'}});
  writeFileSync(join(root,'.env'), [
    'EMAP_CONFIG_SOURCE=environment', 'DB_SERVER=local-map.test', 'DB_NAME=MapLocal',
    'PORT=4322', 'VITE_PORT=4321', 'DB_PASSWORD=map-only',
    'PORTAL_DB_SERVER=portal.test', 'PORTAL_PORT=4330', 'PORTAL_HTTPS_ORIGIN=https://localhost:4331',
    'PORTAL_DB_USER=portal-login', 'PORTAL_JWT_SECRET=portal-secret',
    'FLIGHT_ACIS_DB_NAME=FlightCopy', 'FLIGHT_ACIS_DB_SCHEMA=ops',
    'FLIGHT_FEED_TOKEN=feed-secret'
  ].join('\n'));
  const result = readAppSettings(root,{DB_SERVER:'real-env.test', PORTAL_DB_SERVER:'portal-env.test'});
  assert.deepEqual(result.database, {server:'real-env.test',name:'MapLocal'});
  assert.deepEqual(result.web, {devPort:4321, backendPort:4322});
  assert.deepEqual(result.flights.acis, {database:'FlightCopy',schema:'ops'});
  assert.deepEqual(portalEnvironment(result, {}), {
    PORTAL_DB_SERVER:'portal-env.test', PORTAL_DB_USER:'portal-login',
    PORTAL_PORT:'4330', PORTAL_HTTPS_ORIGIN:'https://localhost:4331'
  });
  assert.doesNotMatch(JSON.stringify(result), /map-only|portal-secret|feed-secret/);
  assert.throws(() => readAppSettings(root,{PORT:'wrong'}), /web.backendPort/);
});

test('an explicitly selected private environment profile works from another directory', t => {
  const root = sample(t);
  mkdirSync(join(root,'profiles'));
  writeFileSync(join(root,'profiles','.env.rehearsal'), 'DB_NAME=MapRehearsal\n');
  assert.deepEqual(readAppSettings(root, {EMAP_CONFIG_SOURCE:'environment', EMAP_ENV_FILE:'profiles/.env.rehearsal'}).database,
    {name:'MapRehearsal'});
  assert.throws(() => readAppSettings(root, {EMAP_CONFIG_SOURCE:'environment', EMAP_ENV_FILE:'profiles/no-such.txt'}), /EMAP_ENV_FILE/);
});


test('JSON holds map database and admin settings while tools retain explicit environment overrides', t => {
  const root = sample(t, {
    database: {server:'map.test', name:'MapJson', user:'map-user', encrypt:false, trustServerCertificate:true},
    auth: {adminUsername:'operator'}
  });
  writeFileSync(join(root, '.env'), 'DB_PASSWORD=private-test-value\nDB_NAME=OldMap\n');
  const settings = readAppSettings(root, {});
  assert.deepEqual(settings.database, {
    server:'map.test', name:'MapJson', user:'map-user', encrypt:false, trustServerCertificate:true
  });
  assert.equal(settings.auth.adminUsername,'operator');
  assert.doesNotMatch(JSON.stringify(settings),/private-test-value/);
  const tools = readDatabaseEnvironment(root, {DB_NAME:'ExplicitRehearsal'});
  assert.equal(tools.DB_SERVER,'map.test');
  assert.equal(tools.DB_NAME,'ExplicitRehearsal');
  assert.equal(tools.DB_USER,'map-user');
  assert.equal(tools.DB_PASSWORD,'private-test-value');
  assert.equal(tools.DB_ENCRYPT,'false');
  assert.equal(tools.DB_TRUST_SERVER_CERTIFICATE,'true');
  assert.equal(readDatabaseEnvironment(root,{}).DB_NAME,'MapJson');
});

test('Portal loads only its own dotenv credentials and process credentials take precedence', t => {
  const root = sample(t, {portal:{target:'rehearsal'}});
  writeFileSync(join(root,'.env'), 'DB_PASSWORD=private-map\nJWT_ACCESS_SECRET=map-signing\nPORTAL_DB_PASSWORD=private-portal\nPORTAL_JWT_SECRET=portal-signing\n');
  const options = readAppSettings(root, {});
  assert.deepEqual(readPortalSecrets(root, {PORTAL_DB_PASSWORD:'provided-portal'}),{
    PORTAL_DB_PASSWORD:'provided-portal', PORTAL_JWT_SECRET:'portal-signing'
  });
  assert.doesNotMatch(JSON.stringify(options),/private|signing/);
  assert.throws(() => readAppSettings(sample(t, {flights:{remote:{url:'https://host.test/feed?api_key=private'}}}),{}),
    /flights.remote.url/);
});
