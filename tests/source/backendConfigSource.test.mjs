import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import assert from 'node:assert/strict';

const dbSource = readFileSync(new URL('../../backend/db.ts', import.meta.url), 'utf8');
const mapSettings = readFileSync(new URL('../../backend/config/mapAppSettings.ts', import.meta.url), 'utf8');
const resolver = readFileSync(new URL('../../backend/config/databaseSettings.ts', import.meta.url), 'utf8');
const tsconfig = JSON.parse(readFileSync(new URL('../../backend/tsconfig.json', import.meta.url), 'utf8'));

test('database connection reads credentials from the environment', () => {
  for (const name of ['DB_CONNECTION_STRING', 'DB_USER', 'DB_PASSWORD']) assert.match(resolver, new RegExp(name));
  assert.doesNotMatch(dbSource, /ConnectionStrings|appsettings\.json/);
  assert.doesNotMatch(resolver, /ConnectionStrings|appsettings\.json/);
});

test('deployed Portal keeps its environment isolated from the map profile', () => {
  assert.match(dbSource, /if \(process\.env\.PORTAL_ISOLATED_DB_CONFIG !== '1'\) loadMapEnvironment\(\)/);
  assert.match(mapSettings, /readDatabaseEnvironment/);
  assert.match(mapSettings, /backendParent\) === 'dist' \? '\.\.\/\.\.' : '\.\.'/);
});

test('backend TypeScript build includes nested source folders', () => {
  assert.ok(tsconfig.include.some(pattern => pattern.includes('**/*.ts')));
});
