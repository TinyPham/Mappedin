import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAIN_HTML_PATH,
  createRootEntryRewritePlugin,
  rewriteRootRequestUrl
} from '../src/config/viteRootEntry.mjs';

test('root requests are internally rewritten to the organized main HTML entry', () => {
  assert.equal(MAIN_HTML_PATH, '/main/html/index.html');
  assert.equal(rewriteRootRequestUrl('/'), MAIN_HTML_PATH);
  assert.equal(rewriteRootRequestUrl('/?mode=kiosk&kioskId=LT-KIOSK-01'), `${MAIN_HTML_PATH}?mode=kiosk&kioskId=LT-KIOSK-01`);
});

test('localized map routes are rewritten to the main HTML entry on browser refresh', () => {
  assert.equal(
    rewriteRootRequestUrl('/vn/693687f4f176dd000ba13a3b'),
    MAIN_HTML_PATH
  );
  assert.equal(
    rewriteRootRequestUrl('/vn/693687f4f176dd000ba13a3b/directions?mode=kiosk&kioskId=LT-KIOSK-01'),
    `${MAIN_HTML_PATH}?mode=kiosk&kioskId=LT-KIOSK-01`
  );
  assert.equal(
    rewriteRootRequestUrl('/en/693687f4f176dd000ba13a3b/directions/?floor=m_1523f7dcde647c40'),
    `${MAIN_HTML_PATH}?floor=m_1523f7dcde647c40`
  );
});

test('admin URLs load the authenticated map entry while preserving query state', () => {
  for (const url of ['/admin', '/admin/']) assert.equal(rewriteRootRequestUrl(url), MAIN_HTML_PATH);
  assert.equal(rewriteRootRequestUrl('/admin?lang=en&floor=3F'), `${MAIN_HTML_PATH}?lang=en&floor=3F`);
  assert.equal(rewriteRootRequestUrl('/administrator'), '/administrator');
  assert.equal(rewriteRootRequestUrl('/api/admin/kiosks'), '/api/admin/kiosks');
});

test('non-root requests and invalid request values remain unchanged', () => {
  assert.equal(rewriteRootRequestUrl('/main/html/admin.html'), '/main/html/admin.html');
  assert.equal(rewriteRootRequestUrl('/assets/main.js'), '/assets/main.js');
  assert.equal(rewriteRootRequestUrl('/api/init-data'), '/api/init-data');
  assert.equal(rewriteRootRequestUrl('/vn/map/unknown'), '/vn/map/unknown');
  assert.equal(rewriteRootRequestUrl(undefined), undefined);
});

test('plugin installs the same rewrite for dev and preview servers', () => {
  const plugin = createRootEntryRewritePlugin();
  assert.equal(plugin.name, 'rewrite-root-to-main-html');

  for (const install of [plugin.configureServer, plugin.configurePreviewServer]) {
    let middleware;
    install({ middlewares: { use: (handler) => { middleware = handler; } } });
    const request = { url: '/?admin=true' };
    let nextCalled = false;
    middleware(request, {}, () => { nextCalled = true; });
    assert.equal(request.url, `${MAIN_HTML_PATH}?admin=true`);
    assert.equal(nextCalled, true);
    const adminRequest = { url: '/admin/?lang=vn' };
    middleware(adminRequest, {}, () => {});
    assert.equal(adminRequest.url, `${MAIN_HTML_PATH}?lang=vn`);
  }
});
