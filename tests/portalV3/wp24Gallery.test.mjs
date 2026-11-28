import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
import { getChromium } from '../e2e/wp02BrowserRuntime.mjs';

const first = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
const revision = (assetId = first, number = 1) => ({ assetId, revision: number });
async function domain() {
  const source = await readFile(new URL('../../backend/portalV3/gallery.ts', import.meta.url), 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 }
  }).outputText;
  const module = { exports: {} };
  new Function('module', 'exports', js)(module, module.exports);
  return module.exports;
}

test('gallery validation returns ordered, independent revision references and localized text', async () => {
  const { validateGallery } = await domain();
  const input = [
    { ...revision(first, 3), alt: { vi: 'Sảnh đón khách', 'en-US': 'Arrivals' }, cover: false },
    { ...revision(second, 1), caption: { vi: 'Cửa số 2' }, cover: true }
  ];
  const result = validateGallery(input);
  assert.deepEqual(result, input);
  result[0].alt.vi = 'Đã sửa';
  assert.equal(input[0].alt.vi, 'Sảnh đón khách');
  assert.deepEqual(validateGallery([]), []);
  assert.equal(validateGallery(Array.from({ length: 20 }, (_, index) => revision(first, index + 1))).length, 20);
});

test('gallery validation rejects malformed references, metadata and oversized lists', async () => {
  const { validateGallery, GalleryValidationError } = await domain();
  const invalid = [null, {}, Array(1), Array.from({ length: 21 }, (_, index) => revision(first, index + 1)),
    [null], [revision('../image')], [revision(first, 0)], [revision(first, '2')], [revision(first, 2147483648)],
    [{ ...revision(), url: '/image' }], [{ ...revision(), cover: 'true' }], [{ ...revision(), alt: [] }],
    [{ ...revision(), caption: { vi: 4 } }], [{ ...revision(), alt: JSON.parse('{"__proto__":"x"}') }]];
  for (const input of invalid) {
    assert.throws(() => validateGallery(input), error => error instanceof GalleryValidationError &&
      error.status === 400 && error.code === 'WP24_INVALID_GALLERY');
  }
});

// Install Playwright as described in the WP02 browser runtime helper, then set WP24_BROWSER_TEST=1.
const browserEnabled = process.env.WP24_BROWSER_TEST === '1';
const origin = 'http://wp24.test';
const assetPath = '/api/admin/asset-library';
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const modulePaths = { public: 'src/portalV3/gallery.js', admin: 'src/admin/portalV3/galleryEditor.js' };
let browser;

test.before(async () => {
  if (browserEnabled) browser = await getChromium().launch({ channel: 'chrome', headless: true });
});
test.after(async () => { await browser?.close(); });

async function fixture(t, module, { api, ...options } = {}) {
  const path = `/${modulePaths[module]}`;
  const source = await readFile(new URL(`../..${path}`, import.meta.url), 'utf8');
  const page = await browser.newPage(options);
  t.after(() => page.close());
  await page.route(`${origin}/**`, async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: '<main id="gallery"></main><button id="outside">Bên ngoài</button>' });
    if (url.pathname === path) return route.fulfill({ contentType: 'text/javascript', body: source });
    if (url.pathname.startsWith(assetPath) && !url.pathname.endsWith('/preview') && api) return api(route, url);
    if (url.pathname.startsWith('/broken')) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ contentType: 'image/png', body: image });
  });
  await page.goto(origin);
  await page.evaluate(async path => { window.galleryModule = await import(path); }, path);
  return page;
}

async function mountPublic(page, options) {
  await page.evaluate(options => {
    const container = document.querySelector('#gallery');
    window.cleanup?.();
    window.cleanup = window.galleryModule.mountPlaceGallery(container, options);
  }, options);
}

test('public gallery handles empty, single legacy and exhausted images without broken placeholders', { skip: !browserEnabled }, async t => {
  const page = await fixture(t, 'public');
  await mountPublic(page, { items: [] });
  assert.equal(await page.locator('#gallery').innerHTML(), '');
  await mountPublic(page, { items: [], legacyUrl: '/legacy.png' });
  await page.waitForFunction(() => document.querySelector('#gallery img')?.naturalWidth > 0);
  assert.equal(await page.locator('#gallery button').count(), 0);
  await mountPublic(page, { items: [{ ...revision(), url: '/broken1' }, { ...revision(), url: '/broken2' }], legacyUrl: '/legacy.png' });
  await page.waitForFunction(() => document.querySelector('#gallery img')?.getAttribute('src')?.endsWith('/legacy.png'));
  assert.equal(await page.locator('#gallery button:visible').count(), 0);
  await mountPublic(page, { items: [], legacyUrl: '/broken-legacy' });
  await page.getByText('Không thể tải ảnh địa điểm.').waitFor();
  assert.equal(await page.locator('#gallery img').count(), 0);
});

test('public gallery starts at cover, resolves locale and supports keyboard and touch under reduced motion', { skip: !browserEnabled }, async t => {
  const page = await fixture(t, 'public', { reducedMotion: 'reduce', hasTouch: true });
  await mountPublic(page, { locale: 'en-GB', intervalMs: 25, items: [
    { ...revision(), url: '/first.png', alt: { vi: 'Ảnh đầu' } },
    { ...revision(second), url: '/cover.png', cover: true, alt: { en: 'Arrivals' }, caption: { vi: 'Sảnh đến' } },
    { ...revision(first, 3), url: '/last.png', alt: { en: 'Exit' } }
  ] });
  await page.getByRole('img', { name: 'Arrivals' }).waitFor();
  assert.equal(await page.locator('#gallery figcaption').textContent(), 'Sảnh đến');
  await page.waitForTimeout(100);
  assert.equal(await page.getByRole('img', { name: 'Arrivals' }).count(), 1);
  const navigation = page.getByRole('button', { name: 'Ảnh tiếp theo' });
  await navigation.focus();
  await page.keyboard.press('ArrowRight');
  await page.getByRole('img', { name: 'Exit' }).waitFor();
  await page.locator('#gallery img').evaluate(img => {
    const touch = clientX => new Touch({ identifier: 1, target: img, clientX, clientY: 5 });
    img.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [touch(100)] }));
    img.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [touch(20)] }));
  });
  await page.getByRole('img', { name: 'Ảnh đầu' }).waitFor();
  await page.evaluate(() => window.cleanup());
  assert.equal(await page.locator('#gallery').innerHTML(), '');
});

test('public gallery rotates and pauses for keyboard focus, with cleanup stopping scheduled work', { skip: !browserEnabled }, async t => {
  const page = await fixture(t, 'public');
  await mountPublic(page, { intervalMs: 180, items: [
    { ...revision(), url: '/first.png', alt: { vi: 'Ảnh đầu' } },
    { ...revision(second), url: '/second.png', alt: { vi: 'Ảnh sau' } }
  ] });
  await page.getByRole('img', { name: 'Ảnh sau' }).waitFor();
  const navigation = page.getByRole('button', { name: 'Ảnh tiếp theo' });
  await navigation.focus();
  const alt = await page.locator('#gallery img').getAttribute('alt');
  await page.waitForTimeout(400);
  assert.equal(await page.locator('#gallery img').getAttribute('alt'), alt);
  await page.locator('#outside').focus();
  await page.waitForFunction(alt => document.querySelector('#gallery img')?.alt !== alt, alt);
  await page.evaluate(() => window.cleanup());
  await page.waitForTimeout(220);
  assert.equal(await page.locator('#gallery img').count(), 0);
});

test('admin adds older approved revisions and preserves localized values when reordering', { skip: !browserEnabled }, async t => {
  const ready = { ...revision(second, 2), kind: 'photo', label: 'Khu chờ', status: 'ready', altText: 'Ghế chờ' };
  const waiting = { ...ready, revision: 3, status: 'quarantined' };
  const page = await fixture(t, 'admin', { api: (route, url) => route.fulfill({ json: url.pathname === assetPath
    ? { assets: [waiting], total: 1 } : { revisions: [waiting, ready] } }) });
  await page.evaluate(input => {
    window.editor = window.galleryModule.mountGalleryEditor(document.querySelector('#gallery'), { items: [input], locale: 'en' });
  }, { ...revision(), caption: { fr: 'Entrée' }, cover: true });
  await page.getByText('Chọn từ thư viện ảnh', { exact: true }).click();
  await page.getByRole('button', { name: 'Xem phiên bản Khu chờ' }).click();
  const add = page.getByRole('button', { name: 'Thêm Khu chờ, phiên bản 2' });
  await add.click();
  assert.equal(await page.getByRole('button', { name: 'Thêm Khu chờ, phiên bản 3' }).count(), 0);
  await page.getByText('Mô tả và chú thích', { exact: true }).last().click();
  await page.getByLabel('Chú thích ảnh – Tiếng Anh', { exact: true }).last().fill('Waiting area');
  await page.getByRole('button', { name: 'Đặt ảnh 2 làm ảnh bìa' }).click();
  await page.getByRole('button', { name: 'Đưa ảnh 2 lên' }).click();
  assert.deepEqual(await page.evaluate(() => window.editor.getValue()), [
    { ...revision(second, 2), alt: { vi: 'Ghế chờ' }, caption: { en: 'Waiting area' }, cover: true },
    { ...revision(), caption: { fr: 'Entrée' } }
  ]);
  await page.getByRole('button', { name: 'Xóa ảnh 2' }).click();
  assert.equal(await page.evaluate(() => window.editor.getValue().length), 1);
  await page.evaluate(() => window.editor.dispose());
  assert.equal(await page.locator('#gallery').innerHTML(), '');
});

test('admin explicitly approves uploaded photos before attaching and safely retries the same review', { skip: !browserEnabled }, async t => {
  const asset = { ...revision(second), kind: 'photo', label: 'Ảnh mới', status: 'quarantined', sha256: 'a'.repeat(64) };
  const requests = [];
  const page = await fixture(t, 'admin', { api: async (route, url) => {
    const request = route.request();
    const body = request.postDataJSON();
    const headers = await request.allHeaders();
    requests.push({ path: url.pathname, body, origin: headers.origin, cookie: headers.cookie });
    if (url.pathname === `${assetPath}/upload`) return route.fulfill({ json: asset });
    if (requests.length === 2) return route.fulfill({ status: 503, json: {} });
    return route.fulfill({ json: { ...asset, status: 'ready' } });
  } });
  await page.context().addCookies([{ name: 'wp24-session', value: 'fixture', url: origin, httpOnly: true }]);
  await page.evaluate(() => {
    window.editor = window.galleryModule.mountGalleryEditor(document.querySelector('#gallery'), {});
  });
  await page.getByText('Tải ảnh mới lên', { exact: true }).click();
  await page.getByLabel('Tệp ảnh').setInputFiles({ name: 'terminal.png', mimeType: 'image/png', buffer: image });
  await page.getByLabel('Tên ảnh', { exact: true }).fill('Ảnh mới');
  await page.getByLabel('Bằng chứng quyền sử dụng').fill('Ảnh thuộc đơn vị vận hành');
  await page.getByRole('button', { name: 'Tải ảnh lên', exact: true }).click();
  await page.getByText('Ảnh mới đang chờ duyệt.').waitFor();
  assert.deepEqual(await page.evaluate(() => window.editor.getValue()), []);
  await page.getByLabel('Ghi chú duyệt').fill('Đã kiểm tra');
  await page.getByRole('button', { name: 'Duyệt ảnh' }).click();
  await page.getByRole('button', { name: 'Thử lại' }).click();
  await page.getByRole('button', { name: 'Thêm Ảnh mới, phiên bản 1' }).click();
  assert.deepEqual(await page.evaluate(() => window.editor.getValue()), [revision(second)]);
  assert.equal(requests[0].body.kind, 'photo');
  assert.equal(requests[0].origin, origin);
  assert.match(requests[0].cookie, /wp24-session=fixture/);
  assert.match(requests[0].body.image, /^data:image\/png;base64,/);
  assert.equal(requests[1].path, `${assetPath}/${second}/revisions/1/review`);
  assert.equal(requests[1].body.expectedSha256, asset.sha256);
  assert.equal(requests[1].body.decision, 'approve');
  assert.deepEqual(requests[1], requests[2]);
});

test('admin renders stored locale codes safely and blocks a cross-origin asset base', { skip: !browserEnabled }, async t => {
  const page = await fixture(t, 'admin');
  let externalRequests = 0;
  await page.route('https://external.test/**', route => { externalRequests++; return route.abort(); });
  const value = { ...revision(), caption: { 'en-ab-cd': 'Cửa vào' } };
  await page.evaluate(item => {
    window.editor = window.galleryModule.mountGalleryEditor(document.querySelector('#gallery'), {
      items: [item], assetBaseUrl: 'https://external.test/assets'
    });
  }, value);
  await page.getByText('Mô tả và chú thích', { exact: true }).click();
  assert.equal(await page.getByLabel('Chú thích ảnh – en-ab-cd').inputValue(), 'Cửa vào');
  await page.getByText('Chọn từ thư viện ảnh', { exact: true }).click();
  await page.getByText('Địa chỉ thư viện ảnh phải cùng nguồn với trang quản trị.').waitFor();
  assert.deepEqual(await page.evaluate(() => window.editor.getValue()), [value]);
  assert.equal(externalRequests, 0);
});
