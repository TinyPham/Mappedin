import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const source = readFileSync(new URL('../../backend/server.ts', import.meta.url), 'utf8');

test('production server serves dedicated admin portal and map editor entries before catch-all', () => {
  const adminRoute = source.indexOf("app.get(['/admin', '/admin/*']");
  const adminMapRoute = source.indexOf("app.get('/admin/map'");
  const catchAll = source.indexOf("app.get('*'");
  assert.ok(adminRoute >= 0, 'dedicated admin route is missing');
  assert.ok(adminMapRoute >= 0, 'admin map route is missing');
  assert.ok(adminMapRoute < adminRoute, 'admin map route must be registered before admin wildcard');
  assert.ok(adminRoute < catchAll, 'admin portal route must be registered before generic catch-all');
  assert.match(source, /sendFrontendEntry\(res,\s*['"]admin\.html['"]\)/);
});
