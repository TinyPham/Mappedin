import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getChromium } from './wp02BrowserRuntime.mjs';

test('the desktop sidebar resizes and remembers its width while the mobile layout stays fluid', async t => {
  const browser = await getChromium().launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
  const html = read('main/html/admin.html')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace('</body>', `<script type="module">
      import { bindPortalSidebarResize } from '/sidebarResize.js';
      document.querySelector('#admin-login-view').hidden = true;
      document.querySelector('#admin-portal-view').hidden = false;
      document.querySelector('.admin-section.active').classList.remove('active');
      document.querySelector('#section-kiosks').classList.add('active');
      document.querySelector('[data-admin-section="kiosks"]').setAttribute('aria-current', 'page');
      bindPortalSidebarResize(document.querySelector('#portal-sidebar-resize'));
    </script></body>`);
  await page.route('https://sidebar-fixture.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    if (path === '/main/css/admin.css') return route.fulfill({ contentType: 'text/css', body: read('main/css/admin.css') });
    if (path === '/sidebarResize.js') return route.fulfill({ contentType: 'text/javascript', body: read('src/admin/sidebarResize.js') });
    return route.fulfill({ status: 404 });
  });
  await page.goto('https://sidebar-fixture.test/');
  const handle = page.getByRole('separator', { name: 'Điều chỉnh chiều rộng thanh điều hướng' });
  await handle.waitFor();
  const sidebar = page.locator('.portal-sidebar');
  const width = async () => (await sidebar.boundingBox()).width;
  assert.equal(Math.round(await width()), 346);
  await page.setViewportSize({ width: 1024, height: 900 });
  assert.equal(await width(), 345);
  await page.setViewportSize({ width: 1920, height: 900 });
  assert.equal(await width(), 384);
  await page.setViewportSize({ width: 1440, height: 900 });
  const grip = await handle.boundingBox();
  const start = Math.round(await width());
  const x = grip.x + grip.width / 2;
  const y = grip.y + grip.height / 2;

  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 40, y, { steps: 4 });
  await page.mouse.up();
  assert.equal(await width(), start + 40);
  await page.reload();
  await handle.waitFor();
  assert.equal(await width(), start + 40);
  await handle.press('End');
  assert.equal(await width(), 400);
  await handle.press('ArrowLeft');
  assert.equal(await width(), 384);
  assert.equal(await handle.getAttribute('aria-valuenow'), '384');
  await handle.press('Home');
  assert.equal(await width(), 220);
  assert.equal(await page.locator('[aria-current="page"]').evaluate(node => getComputedStyle(node).fontWeight), '400');
  assert.equal(await page.locator('.nav-group-label').first().evaluate(node => getComputedStyle(node).fontWeight), '800');

  await handle.press('End');
  await page.setViewportSize({ width: 1024, height: 850 });
  await page.waitForFunction(() => document.querySelector('.portal-sidebar').offsetWidth < 400);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 1024);
  assert.ok(await width() < 400);
  await page.setViewportSize({ width: 390, height: 850 });
  assert.equal(await handle.isVisible(), false);
  assert.equal(await width(), 390);
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.equal(await width(), 400);
});
