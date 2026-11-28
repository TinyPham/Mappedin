import test from 'node:test';
import assert from 'node:assert/strict';
import {readdir} from 'node:fs/promises';
import {makeGuardedBatch,migrationNames,planMigration} from '../../scripts/planPortalOperationalMigration.mjs';

const id='094e6a9c-7690-4dd4-9077-9a76a3d4d5f7';
test('offline migration plan includes every guarded WP patch in dependency order',async()=>{
  const plan=await planMigration(id);
  const files=(await readdir(new URL('../../database/patches/',import.meta.url))).filter(name=>/\d{8}_wp.*\.sql$/.test(name)).sort();
  assert.deepEqual([...migrationNames].sort(),files);
  assert.equal(plan.mode,'review-only');
  assert.equal(plan.database,'MappedIn3DModels_PORTAL');
  assert.match(plan.marker.sql,/DB_NAME\(\).*MappedIn3DModels_PORTAL/);
  for(const batch of plan.batches) {
    assert.match(batch.sql,/DB_NAME\(\).*MappedIn3DModels_PORTAL/);
    assert.match(batch.sql,/DB_ID\(N'MappedIn3DModels_STG'\)/);
    assert.match(batch.sql,/DeploymentId=CONVERT\(uniqueidentifier,'094e6a9c/);
    assert.match(batch.sha256,/^[a-f0-9]{64}$/);
    assert.notEqual(batch.sha256,batch.sourceSha256);
  }
  assert.ok(migrationNames.indexOf('20261119_wp11_asset_library.sql')<migrationNames.indexOf('20261119_wp11_asset_derivatives.sql'));
  assert.ok(migrationNames.indexOf('20261125_wp31_wp39_portal_v3.sql')<migrationNames.indexOf('20261125_wp31_provider_registry.sql'));
});

test('migration rejects invalid identity, unguarded SQL, switches and cross-database references',async()=>{
  const original="IF DB_NAME()<>N'MappedIn3DModels_STG' THROW 51000, 'bad db', 1;";
  assert.throws(()=>makeGuardedBatch(original,'bad-identity'));
  assert.throws(()=>makeGuardedBatch('SELECT 1;',id));
  assert.throws(()=>makeGuardedBatch(original+'\nUSE master;',id));
  assert.throws(()=>makeGuardedBatch(original+'\nGO',id));
  assert.throws(()=>makeGuardedBatch(original+'\nDELETE [MappedIn3DModels].[dbo].[AreaList];',id));
  await assert.rejects(planMigration('bad-identity'));
});

test('production and rehearsal plans use distinct exact targets and markers',async()=>{
  const production=await planMigration(id,{target:'production'});
  const rehearsal=await planMigration(id,{target:'rehearsal'});
  assert.equal(production.database,'MappedIn3DModels');
  assert.equal(rehearsal.database,'MappedIn3DModels_PORTAL_REHEARSAL');
  assert.match(production.marker.sql,/DB_ID\(\)<>ISNULL\(DB_ID\(N'MappedIn3DModels'\),-1\)/);
  assert.match(rehearsal.marker.sql,/DB_ID\(\)=ISNULL\(DB_ID\(N'MappedIn3DModels'\),-1\)/);
  for(const batch of production.batches) {
    assert.match(batch.sql,/Environment=N'production'/);
    assert.match(batch.sql,/IF DB_NAME\(\)(?: COLLATE Latin1_General_100_BIN2)?\s*<>\s*N'MappedIn3DModels'/);
    assert.doesNotMatch(batch.sql,/OR\s+DB_ID\(\)\s*=\s*(?:ISNULL\()?DB_ID\(N'MappedIn3DModels'\)/);
    assert.equal([...batch.sql.matchAll(/OR DB_ID\(\)<>ISNULL\(DB_ID\(N'MappedIn3DModels'\),-1\)/g)].length,2,batch.name);
  }
  for(const batch of rehearsal.batches) {
    assert.match(batch.sql,/Environment=N'rehearsal'/);
    assert.match(batch.sql,/IF DB_NAME\(\)(?: COLLATE Latin1_General_100_BIN2)?\s*<>\s*N'MappedIn3DModels_PORTAL_REHEARSAL'/);
    assert.equal([...batch.sql.matchAll(/OR DB_ID\(\)=ISNULL\(DB_ID\(N'MappedIn3DModels'\),-1\)/g)].length,2,batch.name);
  }
  assert.notEqual(production.marker.sha256,rehearsal.marker.sha256);
  await assert.rejects(planMigration(id,{target:'MappedIn3DModels_STG'}));
});
