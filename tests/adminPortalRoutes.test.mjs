import test from 'node:test';
import assert from 'node:assert/strict';
import { PORTAL_SECTIONS, resolvePortalRoute, portalSectionPath } from '../src/admin/portalRoutes.js';
import { rewriteRootRequestUrl } from '../src/config/viteRootEntry.mjs';

test('portal sections deep-load in dev/preview, preserving queries and separating map editor', () => {
  for (const section of Object.keys(PORTAL_SECTIONS)) {
    const path = portalSectionPath(section);
    assert.equal(resolvePortalRoute(path).section, section);
    assert.equal(rewriteRootRequestUrl(path + '?q=Gate'), '/main/html/admin.html?q=Gate');
  }
  assert.equal(resolvePortalRoute('/admin/places/').section, 'places');
  assert.equal(resolvePortalRoute('/ADMIN/PLACES').section, 'places');
  assert.equal(resolvePortalRoute('/admin/map').kind, 'map');
  assert.equal(rewriteRootRequestUrl('/admin/map?floor=3F'), '/main/html/index.html?floor=3F');
});

test('unknown portal URLs show an explicit not-found page, without falling back to dashboard or passenger map', () => {
  assert.equal(resolvePortalRoute('/admin/unknown').section, 'not-found');
  assert.equal(resolvePortalRoute('/admin/places/unknown').section, 'not-found');
  assert.equal(rewriteRootRequestUrl('/admin/unknown'), '/main/html/admin.html');
  assert.equal(resolvePortalRoute('/administrator'), null);
  assert.equal(rewriteRootRequestUrl('/api/admin/places'), '/api/admin/places');
  assert.throws(() => portalSectionPath('unregistered'));
});
