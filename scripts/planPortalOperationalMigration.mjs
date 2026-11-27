import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

// Explicit dependency order. Never discover and execute arbitrary SQL files.
export const migrationNames=Object.freeze([
  '20261115_wp03_place_floor_registry.sql','20261115_wp03_review_queue.sql',
  '20261116_wp05_staging_releases.sql','20261116_wp06_place_content.sql','20261117_wp06_profile_registry.sql',
  '20261119_wp08_place_history.sql','20261119_wp09_floor_planning.sql','20261119_wp10_category_planning.sql',
  '20261119_wp11_asset_library.sql','20261119_wp11_asset_derivatives.sql','20261122_wp11_model_assets.sql',
  '20261122_wp12_model_templates.sql','20261119_wp13_runtime_config_drafts.sql','20261122_wp1113_staging_publications.sql',
  '20261124_wp11_object_storage.sql','20261124_wp11_staging_publication_leases.sql','20261124_wp19_release_approvals.sql',
  '20261125_wp23_portal_v3.sql','20261125_wp30_portal_service_catalog.sql','20261125_wp31_wp39_portal_v3.sql',
  '20261125_wp31_provider_registry.sql','20261126_wp32_provider_fixture_jobs.sql','20261125_wp35_booking_intents.sql',
  '20261126_wp36_partner.sql','20261126_wp38_wp40_engagement_fixtures.sql','20261126_wp39_metric_dimensions.sql',
  '20261126_wp41_service_templates.sql'
]);
const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const digest=sql=>createHash('sha256').update(sql).digest('hex');
const targets=Object.freeze({
  independent:{database:'MappedIn3DModels_PORTAL',environment:'operational'},
  rehearsal:{database:'MappedIn3DModels_PORTAL_REHEARSAL',environment:'rehearsal'},
  production:{database:'MappedIn3DModels',environment:'production'}
});
function targetSpec(target) {
  if(!Object.hasOwn(targets,target))throw Error('Unknown migration target');
  return targets[target];
}
function databaseGuard(target) {
  const {database}=targetSpec(target);
  const sourceCheck=target==='production'
    ? "OR DB_ID()<>ISNULL(DB_ID(N'MappedIn3DModels'),-1)"
    : "OR DB_ID()=ISNULL(DB_ID(N'MappedIn3DModels'),-1)";
  return `SET XACT_ABORT ON;
IF DB_NAME() COLLATE Latin1_General_100_BIN2 <> N'${database}'
   ${sourceCheck}
   OR DB_ID()=ISNULL(DB_ID(N'MappedIn3DModels_STG'),-1)
    THROW 51990, 'Exact reviewed portal database required', 1;
`;
}

export function makeGuardedBatch(original,identity,target='independent') {
  if(!uuidPattern.test(identity))throw Error('Valid deployment UUID required');
  const {database,environment}=targetSpec(target);
  const guard=/^([ \t]*IF DB_NAME\(\)(?: COLLATE Latin1_General_100_BIN2)?\s*<>\s*)N'MappedIn3DModels_STG'/gm;
  if([...original.matchAll(guard)].length!==1)throw Error('Expected exactly one known staging database guard');
  if(/^\s*(?:USE\s|GO(?:\s|$)|:)/im.test(original)||/\b(?:MappedIn3DModels(?:_STG)?|master|msdb|tempdb)\s*\]?\s*\.\s*\[?dbo\s*\]?\s*\./i.test(original))
    throw Error('Database switching or cross-database object reference is not allowed');
  // Rewrite only the reviewed leading database guard, including its optional
  // source-ID exclusion. Other SQL and the original staging files stay intact.
  const fullGuard=/^([ \t]*IF DB_NAME\(\)(?: COLLATE Latin1_General_100_BIN2)?\s*<>\s*)N'MappedIn3DModels_STG'(?:\s+OR\s+DB_ID\(\)\s*=\s*(?:ISNULL\(DB_ID\(N'MappedIn3DModels'\),\s*-1\)|DB_ID\(N'MappedIn3DModels'\)))?(?=\s+THROW\b)/gm;
  if([...original.matchAll(fullGuard)].length!==1)throw Error('Unrecognized staging database guard condition');
  const sourceCheck=target==='production'
    ? "OR DB_ID()<>ISNULL(DB_ID(N'MappedIn3DModels'),-1)"
    : "OR DB_ID()=ISNULL(DB_ID(N'MappedIn3DModels'),-1)";
  const body=original.replace(fullGuard,`$1N'${database}' ${sourceCheck}`);
  return `${databaseGuard(target)}IF OBJECT_ID(N'dbo.PortalRuntimeIdentity',N'U') IS NULL
    THROW 51991, 'Deployment identity marker required', 1;
IF NOT EXISTS(SELECT 1 FROM dbo.PortalRuntimeIdentity WHERE SingletonId=1 AND Environment=N'${environment}' AND DeploymentId=CONVERT(uniqueidentifier,'${identity}'))
    THROW 51992, 'Deployment identity marker mismatch', 1;
${body}`;
}

export async function planMigration(identity,{target='independent',load=name=>readFile(new URL(`../database/patches/${name}`,import.meta.url),'utf8')}={}) {
  if(!uuidPattern.test(identity))throw Error('Valid deployment UUID required');
  const {database,environment}=targetSpec(target);
  const markerSql=`${databaseGuard(target)}BEGIN TRANSACTION;
DECLARE @markerLock int;
EXEC @markerLock=sys.sp_getapplock @Resource=N'PortalRuntimeIdentity',@LockMode=N'Exclusive',@LockOwner=N'Transaction',@LockTimeout=15000;
IF @markerLock<0 THROW 51993, 'Deployment identity lock unavailable', 1;
IF OBJECT_ID(N'dbo.PortalRuntimeIdentity',N'U') IS NULL
    CREATE TABLE dbo.PortalRuntimeIdentity(SingletonId int NOT NULL PRIMARY KEY CHECK(SingletonId=1),
      DeploymentId uniqueidentifier NOT NULL, Environment nvarchar(20) NOT NULL CHECK(Environment=N'${environment}'));
IF NOT EXISTS(SELECT 1 FROM dbo.PortalRuntimeIdentity WHERE SingletonId=1)
    INSERT dbo.PortalRuntimeIdentity(SingletonId,DeploymentId,Environment) VALUES(1,CONVERT(uniqueidentifier,'${identity}'),N'${environment}');
IF NOT EXISTS(SELECT 1 FROM dbo.PortalRuntimeIdentity WHERE SingletonId=1 AND Environment=N'${environment}' AND DeploymentId=CONVERT(uniqueidentifier,'${identity}'))
    THROW 51992, 'Deployment identity marker mismatch', 1;
COMMIT TRANSACTION;
`;
  const batches=[];
  for(const name of migrationNames) {
    const source=await load(name);
    const sql=makeGuardedBatch(source,identity,target);
    batches.push({name,sourceSha256:digest(source),sha256:digest(sql),sql});
  }
  return {mode:'review-only',database,environment,deploymentId:identity,
    marker:{sha256:digest(markerSql),sql:markerSql},batches};
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const [flag,identity,...extra]=process.argv.slice(2);
  const flags={'--plan':'independent','--plan-rehearsal':'rehearsal','--plan-production':'production'};
  const target=Object.hasOwn(flags,flag)?flags[flag]:undefined;
  if(!target||extra.length)throw Error('Usage: node scripts/planPortalOperationalMigration.mjs --plan|--plan-rehearsal|--plan-production <deployment-uuid>');
  // Only stdout. This script never opens SQL, applies changes, or loads .env.
  console.log(JSON.stringify(await planMigration(identity,{target}),null,2));
}
