import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const serverSource = readFileSync(new URL('../../backend/server.ts', import.meta.url), 'utf8');
const repositorySource = readFileSync(new URL('../../backend/modelRepository.ts', import.meta.url), 'utf8');

test('model SQL reads and guarded editor writes stay behind the repository boundary', () => {
  assert.match(repositorySource, /FROM \[dbo\]\.\[Models3D\]/);
  assert.match(repositorySource, /mapModelRow/);
  assert.match(repositorySource, /commitLegacyModels\(db,\s*sqlTypes,\s*\[model\]\)/);
  assert.match(repositorySource, /commitLegacyModels\(db,\s*sqlTypes,\s*\[\],\s*\[uuid\]\)/);
  assert.match(repositorySource, /commitLegacyModels\(db,\s*sqlTypes,\s*models\)/);
  assert.match(repositorySource, /syncModelOverviewFloor\(db,\s*sqlTypes,\s*overviewFloorId\)/);
  assert.match(repositorySource, /SP_GetAvailableModels/);
  assert.doesNotMatch(repositorySource, /\.execute\('SP_(?:UpsertModel|DeleteModel|UpdateOverviewModelFloorId)'\)/);
  assert.doesNotMatch(serverSource, /\.execute\('SP_(?:GetAllModels|GetModelByUUID|UpsertModel|DeleteModel|GetAvailableModels)'\)/);
});

test('model routes delegate to modelRepository functions and keep admin protection', () => {
  assert.match(serverSource, /getAllModels\(db\)/);
  assert.match(serverSource, /syncOverviewModelFloorId\(db,\s*sql,\s*overviewFloorId\)/);
  assert.match(serverSource, /getModelByUuid\(db,\s*sql,\s*uuid\)/);
  assert.match(serverSource, /upsertModel\(db,\s*sql,\s*req\.body\)/);
  assert.match(serverSource, /deleteModel\(db,\s*sql,\s*uuid\)/);
  assert.match(serverSource, /upsertModels\(db,\s*sql,\s*models\)/);
  assert.match(serverSource, /getAvailableModels\(db\)/);

  assert.match(serverSource, /app\.post\('\/api\/models', requireAdmin/);
  assert.match(serverSource, /app\.delete\('\/api\/models\/:uuid', requireAdmin/);
  assert.match(serverSource, /app\.post\('\/api\/models\/batch', requireAdmin/);
  assert.match(serverSource, /app\.post\('\/api\/models\/sync-overview-floor', requireAdmin/);
  assert.match(serverSource, /app\.post\('\/api\/model-editor\/commit',\s*requireAdmin,\s*createModelEditorCommitHandler\(\{\s*getDbConnection,\s*sql\s*\}\)\)/);
});
