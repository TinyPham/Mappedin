import {isAbsolute,resolve,relative,sep} from 'node:path';

import {portalPort} from '../config/appsettings.cjs';

const deploymentPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const operationalDatabase='MappedIn3DModels_PORTAL';
const targets=Object.freeze({independent:operationalDatabase,rehearsal:'MappedIn3DModels_PORTAL_REHEARSAL','schema-rehearsal':'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL',production:'MappedIn3DModels'});

// No database or filesystem access. Dedicated settings are mandatory even if
// the existing application configuration is available in the environment.
export function operationalConfig(env,root) {
  if(env.PORTAL_OPERATIONAL_ENABLED!=='1')throw Error('Set PORTAL_OPERATIONAL_ENABLED=1 explicitly.');
  const target=env.PORTAL_DEPLOYMENT_TARGET??'independent';
  if(!Object.hasOwn(targets,target))throw Error('Unknown PORTAL_DEPLOYMENT_TARGET.');
  if(target==='production'&&env.PORTAL_PRODUCTION_ACTIVATION!=='approved')throw Error('Production activation requires explicit approval after backup and restore rehearsal.');
  const database=targets[target];
  if(env.PORTAL_DB_NAME!==undefined && env.PORTAL_DB_NAME!==database)throw Error('portal.databaseName does not match the deployment target');
  for(const name of ['PORTAL_DB_SERVER','PORTAL_DB_USER','PORTAL_DB_PASSWORD','PORTAL_DEPLOYMENT_ID','PORTAL_JWT_SECRET','PORTAL_ASSET_ROOT','PORTAL_HTTPS_ORIGIN']) {
    if(typeof env[name]!=='string'||!env[name].trim())throw Error(`Missing ${name}`);
  }
  if(env.PORTAL_DB_USER.trim().toLowerCase()==='sa')throw Error('A dedicated non-sa database login is required.');
  const tlsCaFile=env.PORTAL_DB_TLS_CA_FILE??'';
  const tlsServerName=env.PORTAL_DB_TLS_SERVER_NAME??'';
  if(tlsCaFile&&!isAbsolute(tlsCaFile))throw Error('PORTAL_DB_TLS_CA_FILE must be an absolute path.');
  if(tlsServerName&&(!tlsCaFile||!['127.0.0.1','::1','localhost'].includes(env.PORTAL_DB_SERVER)||!/^[-._a-zA-Z0-9]+$/.test(tlsServerName)))
    throw Error('An explicit SQL TLS name is allowed only on loopback with a private CA file.');
  if(!deploymentPattern.test(env.PORTAL_DEPLOYMENT_ID))throw Error('Invalid PORTAL_DEPLOYMENT_ID');
  if(env.PORTAL_JWT_SECRET.length<32||env.PORTAL_JWT_SECRET===env.JWT_ACCESS_SECRET)throw Error('A dedicated JWT secret of at least 32 characters is required.');
  const origin=new URL(env.PORTAL_HTTPS_ORIGIN);
  if(origin.protocol!=='https:'||origin.origin!==env.PORTAL_HTTPS_ORIGIN)throw Error('An exact HTTPS origin is required.');
  let legacyOrigin=null;
  if(env.PORTAL_LEGACY_ORIGIN) {
    const legacy=new URL(env.PORTAL_LEGACY_ORIGIN);
    if(target!=='production'||legacy.protocol!=='https:'||legacy.origin!==env.PORTAL_LEGACY_ORIGIN||legacy.origin===origin.origin)
      throw Error('The legacy map origin requires a distinct HTTPS production origin.');
    legacyOrigin=legacy.origin;
  }
  const port=Number(env.PORTAL_PORT??'3107');
  if(!portalPort(port))throw Error('Choose a dedicated PORTAL_PORT.');
  if(!isAbsolute(env.PORTAL_ASSET_ROOT))throw Error('PORTAL_ASSET_ROOT must be an absolute path.');
  const assetRoot=resolve(env.PORTAL_ASSET_ROOT);
  const fromWorkspace=relative(resolve(root),assetRoot);
  if(!fromWorkspace||(!fromWorkspace.startsWith('..'+sep)&&fromWorkspace!=='..'&&!isAbsolute(fromWorkspace)))throw Error('Choose a dedicated asset volume outside the workspace.');
  return {identity:env.PORTAL_DEPLOYMENT_ID,target,database,origin:origin.origin,legacyOrigin,port,assetRoot,environment:{
    PORTAL_ISOLATED_DB_CONFIG:'1',NODE_ENV:'production',DB_CONNECTION_STRING:'',DB_NAME:database,
    DB_SERVER:env.PORTAL_DB_SERVER,DB_USER:env.PORTAL_DB_USER,DB_PASSWORD:env.PORTAL_DB_PASSWORD,
    DB_ENCRYPT:'true',DB_TRUST_SERVER_CERTIFICATE:'false',JWT_ACCESS_SECRET:env.PORTAL_JWT_SECRET,
    DB_TLS_CA_FILE:tlsCaFile,DB_TLS_SERVER_NAME:tlsServerName,
    ADMIN_USERNAME:'',ADMIN_PASSWORD_HASH:'',WP06_STAGING_ENABLED:'1',WP11_ASSET_OBJECT_ROOT:assetRoot,
    WP14_STAGING_ENABLED:'0',WP15_STAGING_ENABLED:'0',WP19_STAGING_EXECUTION:'1',WP19_STAGING_SCHEDULER:'0',
    WP05_OUTBOX_ENABLED:'0',PORTAL_V3_STAGING:'1',PORTAL_V3_TEST_SITE:'default',
    PORTAL_V3_PARTNER_TRIAL:'0',PORTAL_V3_ENGAGEMENT_FIXTURES:'0'
  }};
}
