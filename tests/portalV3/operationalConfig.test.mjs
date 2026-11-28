import test from 'node:test';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {operationalConfig,operationalDatabase} from '../../scripts/portalOperationalConfig.mjs';

const root=resolve('workspace');
const fixture={PORTAL_OPERATIONAL_ENABLED:'1',PORTAL_DB_SERVER:'db.example.test',PORTAL_DB_USER:'portal-only',
  PORTAL_DB_PASSWORD:'fixture',PORTAL_DEPLOYMENT_ID:'094e6a9c-7690-4dd4-9077-9a76a3d4d5f7',
  PORTAL_JWT_SECRET:'fixture-only-secret-not-used-for-real-authentication',
  PORTAL_HTTPS_ORIGIN:'https://portal.example.test',PORTAL_ASSET_ROOT:resolve('isolated-assets'),
  DB_NAME:'MappedIn3DModels',DB_CONNECTION_STRING:'legacy',PORTAL_V3_TEST_SITE:'fixture-0123456789abcdef',
  PORTAL_V3_ENGAGEMENT_FIXTURES:'1'};

test('operational preview pins independent credentials, TLS and disabled fixtures',()=>{
  const result=operationalConfig(fixture,root);
  assert.equal(result.environment.DB_NAME,operationalDatabase);
  assert.equal(result.environment.DB_CONNECTION_STRING,'');
  assert.equal(result.environment.DB_TRUST_SERVER_CERTIFICATE,'false');
  assert.equal(result.environment.PORTAL_V3_TEST_SITE,'default');
  assert.equal(result.environment.PORTAL_V3_ENGAGEMENT_FIXTURES,'0');
  assert.equal(result.environment.NODE_ENV,'production');
  assert.equal(result.environment.ADMIN_PASSWORD_HASH,'');
});

test('operational preview refuses inherited legacy settings and invalid configuration',()=>{
  for(const change of [{PORTAL_OPERATIONAL_ENABLED:'0'},{PORTAL_DB_SERVER:undefined},{PORTAL_DB_USER:'sa'},
    {PORTAL_DEPLOYMENT_ID:'wrong'},{PORTAL_JWT_SECRET:'short'},{JWT_ACCESS_SECRET:fixture.PORTAL_JWT_SECRET},
    {PORTAL_ASSET_ROOT:resolve(root,'uploads')},{PORTAL_HTTPS_ORIGIN:'http://portal.example.test'},
    {PORTAL_HTTPS_ORIGIN:'https://portal.example.test/path'},{PORTAL_PORT:'3007'}]) {
    assert.throws(()=>operationalConfig({...fixture,...change},root));
  }
});

test('operational SQL TLS accepts a private CA and confines server name overrides to loopback',()=>{
  const caFile=resolve('certificates/sql.pem');
  const pem={PORTAL_DB_TLS_CA_FILE:caFile};
  const name={PORTAL_DB_TLS_SERVER_NAME:'SSL_Self_Signed_Fallback'};
  const loopback={...fixture,PORTAL_DB_SERVER:'127.0.0.1'};
  const configured=operationalConfig({...loopback,...pem,...name},root).environment;
  assert.equal(configured.DB_TLS_CA_FILE,caFile);
  assert.equal(configured.DB_TLS_SERVER_NAME,name.PORTAL_DB_TLS_SERVER_NAME);
  assert.equal(configured.DB_TRUST_SERVER_CERTIFICATE,'false');
  assert.equal(operationalConfig({...fixture,...pem},root).environment.DB_TLS_CA_FILE,caFile);
  assert.equal(operationalConfig({...fixture,DB_TLS_CA_FILE:'unrelated'},root).environment.DB_TLS_CA_FILE,'');
  assert.throws(()=>operationalConfig({...loopback,...name},root),/loopback/);
  assert.throws(()=>operationalConfig({...fixture,...pem,...name},root),/loopback/);
  assert.throws(()=>operationalConfig({...loopback,PORTAL_DB_TLS_CA_FILE:'relative.pem'},root),/absolute/);
});

test('production target is explicit and requires activation approval',()=>{
  assert.throws(()=>operationalConfig({...fixture,PORTAL_DEPLOYMENT_TARGET:'production'},root),/approval/);
  const prod=operationalConfig({...fixture,PORTAL_DEPLOYMENT_TARGET:'production',PORTAL_PRODUCTION_ACTIVATION:'approved'},root);
  assert.equal(prod.target,'production');
  assert.equal(prod.database,'MappedIn3DModels');
  assert.equal(prod.environment.DB_NAME,prod.database);
  assert.equal(prod.environment.PORTAL_V3_ENGAGEMENT_FIXTURES,'0');
  assert.equal(prod.legacyOrigin,null);
  const active={...fixture,PORTAL_DEPLOYMENT_TARGET:'production',PORTAL_PRODUCTION_ACTIVATION:'approved'};
  assert.equal(operationalConfig({...active,PORTAL_LEGACY_ORIGIN:'https://map.example.test'},root).legacyOrigin,'https://map.example.test');
  assert.throws(()=>operationalConfig({...active,PORTAL_LEGACY_ORIGIN:fixture.PORTAL_HTTPS_ORIGIN},root));
  assert.throws(()=>operationalConfig({...active,PORTAL_LEGACY_ORIGIN:'https://map.example.test/admin'},root));
  assert.throws(()=>operationalConfig({...fixture,PORTAL_LEGACY_ORIGIN:'https://map.example.test'},root));
  const rehearsal=operationalConfig({...fixture,PORTAL_DEPLOYMENT_TARGET:'rehearsal'},root);
  assert.equal(rehearsal.environment.DB_NAME,'MappedIn3DModels_PORTAL_REHEARSAL');
  assert.throws(()=>operationalConfig({...fixture,PORTAL_DEPLOYMENT_TARGET:'__proto__'},root));
});
