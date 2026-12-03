import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const serverSource = await readFile(new URL('../../backend/server.ts', import.meta.url), 'utf8');

test('without a shared override the deployment PORT still precedes legacy appsettings', () => {
  assert.match(
    serverSource,
    /const PORT\s*=\s*mapAppSettings\.web\?\.backendPort\s*\?\?\s*\(process\.env\.PORT\s*\|\|\s*appSettings\.AppSettings\?\.Port\s*\|\|\s*3002\)/
  );
});
