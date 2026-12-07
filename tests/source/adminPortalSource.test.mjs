import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const html = readFileSync(new URL('../../main/html/admin.html', import.meta.url), 'utf8');
const source = readFileSync(new URL('../../main/main-function/admin.ts', import.meta.url), 'utf8');
const css = readFileSync(new URL('../../main/css/admin.css', import.meta.url), 'utf8');

test('admin portal has a dedicated login gate and management navigation', () => {
  assert.match(html, /id="admin-login-view"/);
  assert.match(html, /id="admin-portal-view"/);
  assert.match(html, /data-admin-section="dashboard"/);
  assert.match(html, /data-admin-section="kiosks"/);
  assert.match(html, /data-admin-section="locations"/);
  assert.match(html, /data-admin-section="account"/);
  assert.match(html, /href="\/admin\/map"/);
});

test('admin portal uses cookie-backed auth and password change endpoints', () => {
  assert.match(source, /\/auth\/me/);
  assert.match(source, /\/auth\/login/);
  assert.match(source, /\/auth\/logout/);
  assert.match(source, /\/auth\/change-password/);
  assert.match(source, /credentials:\s*['"]include['"]/);
});

test('admin portal returns a successful login to the requested map editor route', () => {
  assert.match(source, /URLSearchParams\(window\.location\.search\)[\s\S]*get\(['"]next['"]\)/);
  assert.match(source, /window\.location\.assign\([\s\S]*next/);
});

test('admin portal manages kiosks through protected admin APIs', () => {
  assert.match(source, /\/admin\/kiosks/);
  assert.match(html, /id="kiosk-admin-list"/);
  assert.match(html, /id="kiosk-admin-form"/);
});

test('admin login uses the full ACV logo over a blurred current-map backdrop', () => {
  assert.match(html, /class="login-brand-logo"[^>]+src="\/ACV-Full\.png"/);
  assert.match(css, /\.login-shell::before[\s\S]*admin-map-preview\.png/);
  assert.match(css, /filter:\s*blur\(/);
});

test('admin portal uses the compact ACV logo beside the portal title', () => {
  assert.match(html, /class="portal-brand"[^>]*>\s*<img class="portal-brand-logo"[^>]+src="\/logoACV\.jpg"/);
});

test('admin login password toggle uses accessible eye icons instead of text', () => {
  assert.match(html, /id="admin-login-password-toggle"[^>]+aria-pressed="false"/);
  assert.match(html, /data-password-icon="show"/);
  assert.match(html, /data-password-icon="hide"[^>]+hidden/);
  assert.doesNotMatch(html, /id="admin-login-password-toggle"[^>]*>\s*(Hiện|Ẩn)\s*<\/button>/);
  assert.match(source, /setAttribute\(['"]aria-pressed['"]/);
  assert.match(source, /querySelector<SVGElement>\(['"]\[data-password-icon="show"\]['"]\)/);
  assert.doesNotMatch(source, /admin-login-password-toggle['"]\)\.textContent/);
});

test('admin login back control uses a dedicated arrow icon and strong link styling', () => {
  assert.match(html, /class="back-link"[^>]*>[\s\S]*class="back-link-icon"[\s\S]*Trở về bản đồ/);
  assert.match(css, /\.back-link\s*\{[\s\S]*font-weight:\s*(?:7\d\d|800|bold)/);
  assert.match(css, /\.back-link-icon/);
});
