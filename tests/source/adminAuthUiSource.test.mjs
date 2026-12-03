import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const source = readFileSync(new URL('../../main/main-function/index.ts', import.meta.url), 'utf8');

test('admin query parameter opens login but does not disable viewer mode by itself', () => {
  assert.match(source, /let\s+isViewOnly\s*=\s*true/);
  assert.match(source, /const\s+isAdminLoginRequested\s*=/);
  assert.doesNotMatch(source, /if\s*\(\s*hasAdminParam\s*\)\s*return\s+false/);
});

test('the map editor requests login through the dedicated portal without granting admin rights', () => {
  assert.match(source, /isAdminMapPath\(window\.location\.pathname\)/);
  assert.match(source, /adminMap:\s*isAdminMapRoute/);
  assert.match(source, /window\.location\.replace\(`\/admin\?next=\$\{encodeURIComponent\(next\)\}`\)/);
  assert.match(source, /let\s+isViewOnly\s*=\s*true/);
});

test('frontend checks admin session through cookie-backed auth endpoint', () => {
  assert.match(source, /\/auth\/me/);
  assert.match(source, /\/auth\/logout/);
  assert.match(source, /credentials:\s*['"]include['"]/);
  assert.match(source, /setAdminAuthenticated\(true\)/);
  assert.match(source, /setAdminAuthenticated\(false\)/);
});

test('logout on admin login URL returns to the login dialog', () => {
  const logoutIndex = source.indexOf('/auth/logout');
  assert.notEqual(logoutIndex, -1, 'logout request must exist');
  const logoutBlock = source.slice(logoutIndex, logoutIndex + 500);
  assert.match(logoutBlock, /setAdminAuthenticated\(false\)/);
  assert.match(logoutBlock, /isAdminLoginRequested[\s\S]*showAdminLoginDialog\(\)/);
});

test('admin write requests include credentials for JWT cookies', () => {
  const writeSource = source + readFileSync(new URL('../../main/main-function/locationAdmin.ts', import.meta.url), 'utf8');
  const writeMarkers = [
    '/models/sync-overview-floor',
    '/models`,',
    '/models/${uuid}',
    '/areas/sync',
    '/categories/subcategory/${subCatId}/assign',
    '/api/upload-image',
    '/admin/locations/${encodeURIComponent(id)}`',
    '/area-colors'
  ];

  for (const marker of writeMarkers) {
    const markerIndex = writeSource.indexOf(marker);
    assert.notEqual(markerIndex, -1, `Missing write request marker ${marker}`);
    const requestBlock = writeSource.slice(markerIndex, markerIndex + 500);
    assert.match(requestBlock, /credentials:\s*['"]include['"]/, `Write request ${marker} must include credentials`);
  }
});

test('admin login password field has a visibility toggle', () => {
  assert.match(source, /id="admin-login-password-toggle"/);
  assert.match(source, /passwordInput\.type\s*=\s*passwordInput\.type\s*===\s*['"]password['"]\s*\?\s*['"]text['"]\s*:\s*['"]password['"]/);
});
