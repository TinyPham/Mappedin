// Run against the built portal with local fixture APIs.
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {extname, resolve, sep} from 'node:path';
import {after, test} from 'node:test';
import {getChromium} from '../../../tests/e2e/wp02BrowserRuntime.mjs';
import {rewriteRootRequestUrl} from '../../config/viteRootEntry.mjs';

const origin = 'http://store-workspace-ui.invalid';
const workspace = '/api/admin/v3/store-workspace';
const access = '/api/admin/v3/store-access';
const dist = resolve(import.meta.dirname, '../../../dist');
const [placeId, secondId, groupId, campaignId] = [1, 2, 3, 4].map(
  id => '00000000-0000-4000-8000-' + String(id).padStart(12, '0')
);
const places = [{id: placeId, name: 'Cửa hàng A'}, {id: secondId, name: 'Cửa hàng B'}];
const hash = 'a'.repeat(64);
const draft = {names: {en: 'Store A'}, descriptions: {en: 'English description'}, codes: ['A01'],
  website: 'https://example.com', type: 'shop', extras: {brand: 'Example'}, active: false};
const campaignValue = {name: 'Ưu đãi mùa đông', kind: 'sale', placeIds: [placeId], channels: ['web'],
  startsAt: '2030-01-01T00:00:00.000Z', endsAt: '2030-02-01T00:00:00.000Z',
  enabled: true, sponsored: false, priority: 0};

let browser;
after(async () => {if (browser) await (await browser).close();});

async function openPortal(t, {
  role = 'operator', enabled = true, actions = [[], []], path = '/admin', login = false, review = false,
  campaign = null, publishError = null, staleAccount = false, environment
} = {}) {
  browser ??= getChromium().launch({channel: 'chrome', headless: true});
  const page = await (await browser).newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(2600);
  const requests = [];
  const operator = {id: 17, role: 'operator', username: 'store-operator', isActive: true, tokenVersion: 1};
  const users = staleAccount ? [{...operator, permissions: ['dashboard:view']}] : [];
  const groups = [];
  let restricted = false;
  let loggedIn = !login;
  let scope = {restricted: false, revision: operator.tokenVersion + Number(staleAccount), grants: []};
  let place = {place: {...draft, id: placeId, revision: 6, codes: ['LEGACY', 'A01'],
    names: {vi: 'Cửa hàng A', en: 'Store A'}, descriptions: {vi: 'Mô tả cũ', en: 'English description'},
    phone: '01234'}, draft, sourceHash: hash};
  let campaigns = campaign ? [campaign] : review
    ? [{id: campaignId, revision: 3, status: 'pending', value: campaignValue, publishedRevision: 2}] : [];
  const session = {authenticated: true, username: 'fixture', role, authMode: 'database', mustChangePassword: false,
    placeRestricted: role === 'operator', permissions: role === 'operator' ? ['dashboard:view', 'kiosks:view'] : null};
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const pathname = url.pathname;
    if (url.origin !== origin) return route.abort();
    if (!pathname.startsWith('/api/')) {
      const file = resolve(dist, rewriteRootRequestUrl(pathname).slice(1));
      if (!file.startsWith(dist + sep)) return route.fulfill({status: 404});
      const mime = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css'};
      try {return await route.fulfill({contentType: mime[extname(file)], body: await readFile(file)});}
      catch {return route.fulfill({status: 404});}
    }
    const method = req.method();
    const payload = req.postDataJSON();
    requests.push({pathname, method, payload});
    const json = (value, status = 200) => route.fulfill({status, json: value});
    if (pathname === '/api/auth/me') return loggedIn ? json(session) : json({}, 401);
    if (pathname === '/api/auth/login') {
      loggedIn = true;
      return json(session);
    }
    if (pathname === '/api/init-data') return json({
      portalCapabilities: {storeWorkspace: enabled, environment, stagingWorkflows: Boolean(environment)}
    });
    if (pathname === '/api/admin/kiosks' || pathname === '/api/models') return json([]);
    if (pathname === '/api/auth/users') {
      if (method === 'GET') return json({items: users});
      restricted = payload.placeRestricted === true;
      scope.restricted = restricted;
      const item = {...operator, username: payload.username, permissions: payload.permissions, placeRestricted: restricted};
      users.push(item);
      return json({item}, 201);
    }
    if (pathname === access + '/catalog') return json({places, groups});
    if (pathname === '/api/auth/users/17' && method === 'POST') {
      if (payload.expectedVersion !== scope.revision) return json({error: 'Stale account'}, 409);
      users[0] = {...users[0], tokenVersion: ++scope.revision, permissions: payload.permissions, isActive: payload.isActive};
      return json({item: users[0]});
    }
    if (pathname === access + '/groups' && method === 'POST') {
      const group = {id: groupId, revision: payload.expectedRevision + 1, name: payload.name, placeIds: payload.placeIds};
      groups[0] = group;
      return json(group);
    }
    if (pathname === access + '/accounts/17') {
      if (method === 'GET') {
        if (staleAccount) users[0] = {...users[0], tokenVersion: scope.revision, permissions: ['kiosks:view']};
        return json(scope);
      }
      if (payload.expectedRevision !== scope.revision) return json({error: 'Stale scope'}, 409);
      scope = {restricted: payload.restricted, revision: scope.revision + 1, grants: payload.grants};
      return json(scope);
    }
    if (pathname === workspace) return json({places: places.map((item, index) => ({...item, actions: actions[index]})),
      campaigns, canReview: review});
    if (pathname === workspace + '/places/' + placeId) {
      if (method === 'GET') return json(place);
      if (payload.expectedRevision !== place.place.revision || payload.sourceHash !== hash) return json({error: 'Stale profile'}, 409);
      const fields = Object.keys(payload.value);
      if (!fields.length || fields.some(key => !['names', 'descriptions', 'phone', 'website', 'schedule'].includes(key))) {
        return json({error: 'Unsupported profile fields'}, 400);
      }
      const mergeProfile = profile => ({...profile, ...payload.value,
        names: {...profile.names, ...payload.value.names}, descriptions: {...profile.descriptions, ...payload.value.descriptions}});
      place = {...place, draft: mergeProfile(place.draft),
        place: {...mergeProfile(place.place), revision: place.place.revision + 1}};
      return json({id: placeId, revision: place.place.revision});
    }
    if (pathname === workspace + '/campaigns' && method === 'POST') {
      if (payload.value.asset || payload.value.sponsored) return json({error: 'Unsupported campaign fields'}, 400);
      if (payload.action === 'publish' && publishError) return json(publishError, 409);
      const campaign = {id: campaignId, revision: payload.expectedRevision + 1,
        status: payload.action === 'submit' ? 'pending' : 'published', value: payload.value,
        publishedRevision: payload.action === 'publish' ? payload.expectedRevision + 1 : null};
      campaigns = [campaign];
      return json(campaign);
    }
    if (pathname === workspace + '/campaigns/' + campaignId + '/review' && method === 'POST') {
      campaigns = [{...campaigns[0], revision: campaigns[0].revision + 1,
        status: payload.action === 'approve' ? 'published' : 'rejected',
        publishedRevision: payload.action === 'approve' ? campaigns[0].revision + 1 : campaigns[0].publishedRevision}];
      return json(campaigns[0]);
    }
    return json({error: 'FIXTURE_NOT_FOUND'}, 404);
  });
  await page.goto(origin + path);
  if (login) {
    await page.locator('#admin-login-username').fill('fixture');
    await page.locator('#admin-login-password').fill('fixture-password');
    await page.locator('#admin-login-form button[type="submit"]').click();
  }
  return {page, requests, get profileDraft() {return place.draft;},
    posts: pathname => requests.filter(req => req.pathname === pathname && req.method === 'POST').map(req => req.payload)};
}

const button = (root, name) => root.getByRole('button', {name, exact: true});
const check = (root, name) => root.getByRole('checkbox', {name, exact: true});

test('environment badge is hidden in production and has no leading dot in staging', async t => {
  const production = await openPortal(t, {role: 'admin', environment: 'production'});
  await production.page.locator('#section-dashboard.active').waitFor();
  assert.equal(await production.page.locator('.portal-environment').isVisible(), false);

  const staging = await openPortal(t, {role: 'admin', environment: 'staging'});
  const badge = staging.page.locator('.portal-environment');
  await badge.waitFor();
  assert.equal(await badge.textContent(), 'Môi trường kiểm thử');
  assert.equal(await badge.evaluate(element => getComputedStyle(element, '::before').content), 'none');
});

test('mobile portal navigation opens on demand and returns focus to the selected page', async t => {
  const {page} = await openPortal(t, {path: '/admin/store-workspace'});
  await page.setViewportSize({width: 390, height: 844});
  const menu = button(page, 'Menu quản trị');
  const nav = page.getByRole('navigation', {name: 'Điều hướng quản trị', includeHidden: true});
  await menu.waitFor();
  assert.equal(await menu.getAttribute('aria-expanded'), 'false');
  assert.equal(await nav.isVisible(), false);

  await menu.press('Enter');
  assert.equal(await menu.getAttribute('aria-expanded'), 'true');
  assert.equal(await button(nav, 'Không gian cửa hàng').getAttribute('aria-current'), 'page');
  await button(nav, 'Tài khoản').press('Escape');
  assert.equal(await menu.getAttribute('aria-expanded'), 'false');
  assert.equal(await menu.evaluate(element => element === document.activeElement), true);
  await menu.press('Enter');
  await button(nav, 'Tài khoản').click();
  await page.waitForURL('**/admin/account');
  assert.equal(await menu.getAttribute('aria-expanded'), 'false');
  assert.equal(await nav.isVisible(), false);
  assert.equal(await page.locator(':focus').getAttribute('id'), 'portal-page-title');
});

test('restricted login opens the workspace and keeps view-only operators out of create flows', async t => {
  const {page, requests} = await openPortal(t, {login: true});
  await page.waitForURL('**/admin/store-workspace');
  const section = page.locator('#section-store-workspace');
  await section.getByText('Cửa hàng A', {exact: true}).waitFor();
  assert.deepEqual((await page.locator('.portal-nav button:visible').allTextContents()).sort(),
    ['Không gian cửa hàng', 'Tài khoản'].sort());
  assert.equal(await button(section, 'Tạo chiến dịch').count(), 0);
  assert.equal(await button(section, 'Gửi duyệt').count(), 0);
  assert.equal(await button(section, 'Tự đăng').count(), 0);
  assert.equal(requests.some(req => req.pathname === '/api/admin/kiosks'), false);
  await page.reload();
  await section.getByText('Cửa hàng A', {exact: true}).waitFor();
  await button(page.locator('.portal-nav'), 'Tài khoản').click();
  await page.waitForURL('**/admin/account');
  await page.goBack();
  await section.getByText('Cửa hàng A', {exact: true}).waitFor();
  await page.goto(origin + '/admin/kiosks');
  await page.waitForURL('**/admin/store-workspace');
});

test('feature flags preserve regular admin navigation and the existing operator creation payload', async t => {
  const {page, requests, posts} = await openPortal(t, {role: 'admin', enabled: false, path: '/admin/store-workspace'});
  await page.waitForURL(origin + '/admin');
  const nav = page.locator('.portal-nav');
  await button(nav, 'Tài khoản').click();
  await page.getByRole('heading', {name: 'Quản lý tài khoản vận hành'}).waitFor();
  assert.equal(await button(nav, 'Không gian cửa hàng').count(), 0);
  assert.equal(await check(page, 'Chỉ quản lý cửa hàng được giao').count(), 0);
  const form = page.locator('#account-user-form');
  await form.getByLabel('Tên đăng nhập', {exact: true}).fill('regular-operator');
  await form.getByLabel('Mật khẩu tạm thời', {exact: true}).fill('fixture-password');
  await check(form, 'Tổng quan – Xem').check();
  await button(form, 'Lưu tài khoản').click();
  await page.getByRole('cell', {name: 'regular-operator'}).waitFor();
  assert.deepEqual(posts('/api/auth/users'), [{username: 'regular-operator', password: 'fixture-password', permissions: ['dashboard:view']}]);
  assert.equal(requests.some(req => req.pathname.startsWith(access) || req.pathname.startsWith(workspace)), false);
});

test('admin creates and revises a named group with several stores', async t => {
  const {page, posts} = await openPortal(t, {role: 'admin', path: '/admin/account'});
  const groups = page.locator('#account-store-groups');
  await groups.getByLabel('Tên nhóm').fill('Cửa hàng nội địa');
  for (const {name} of places) await check(groups, name).check();
  await button(groups, 'Lưu nhóm').click();
  await groups.getByLabel('Nhóm cửa hàng').getByRole('option', {name: 'Cửa hàng nội địa'}).waitFor({state: 'attached'});
  await groups.getByLabel('Tên nhóm').fill('Cửa hàng nhà ga');
  await check(groups, places[0].name).uncheck();
  await button(groups, 'Lưu nhóm').click();
  await groups.getByLabel('Nhóm cửa hàng').getByRole('option', {name: 'Cửa hàng nhà ga'}).waitFor({state: 'attached'});
  assert.deepEqual(posts(access + '/groups'), [
    {id: null, expectedRevision: 0, name: 'Cửa hàng nội địa', placeIds: [placeId, secondId]},
    {id: groupId, expectedRevision: 1, name: 'Cửa hàng nhà ga', placeIds: [secondId]}
  ]);
});

test('admin creates a restricted operator and sets direct and named group grants', async t => {
  const {page, posts} = await openPortal(t, {role: 'admin', path: '/admin/account'});
  const groups = page.locator('#account-store-groups');
  await groups.getByLabel('Tên nhóm').fill('Nhóm nhà ga');
  await check(groups, places[1].name).check();
  await button(groups, 'Lưu nhóm').click();
  await groups.getByLabel('Nhóm cửa hàng').getByRole('option', {name: 'Nhóm nhà ga'}).waitFor({state: 'attached'});
  const form = page.locator('#account-user-form');
  await form.getByLabel('Tên đăng nhập', {exact: true}).fill('store-operator');
  await form.getByLabel('Mật khẩu tạm thời', {exact: true}).fill('fixture-password');
  await check(page, 'Tổng quan – Xem').check();
  await check(page, 'Chỉ quản lý cửa hàng được giao').check();
  await button(page, 'Lưu tài khoản').click();
  const scope = page.locator('#account-store-scope');
  await check(scope, 'Giới hạn theo cửa hàng được giao').waitFor();
  assert.equal(await check(scope, 'Giới hạn theo cửa hàng được giao').isChecked(), true);
  const direct = scope.getByRole('row', {name: /Cửa hàng A/});
  const viewOnly = scope.getByRole('row', {name: /Cửa hàng B/});
  const named = scope.getByRole('row', {name: /Nhóm nhà ga/});
  await check(direct, 'Sửa hồ sơ').check();
  await check(viewOnly, 'Xem').check();
  await check(named, 'Gửi duyệt').check();
  await check(named, 'Tự đăng').check();
  await button(scope, 'Lưu phạm vi').click();
  await scope.getByText('Đã lưu phạm vi cửa hàng.', {exact: true}).waitFor();
  assert.deepEqual(posts('/api/auth/users'), [{username: 'store-operator', password: 'fixture-password', permissions: [], placeRestricted: true}]);
  assert.deepEqual(posts(access + '/accounts/17'), [{restricted: true, expectedRevision: 1, grants: [
    {targetType: 'place', targetId: placeId, actions: ['place:edit']},
    {targetType: 'place', targetId: secondId, actions: []},
    {targetType: 'group', targetId: groupId, actions: ['campaign:submit', 'campaign:publish']}
  ]}]);
  await button(form, 'Lưu tài khoản').click();
  await page.getByText('Đã cập nhật danh sách tài khoản.', {exact: true}).waitFor();
  assert.deepEqual(posts('/api/auth/users/17'), [{expectedVersion: 2, permissions: [], isActive: true}]);
});

test('reading a newer scope does not let stale account settings overwrite a newer account edit', async t => {
  const {page, posts} = await openPortal(t, {role: 'admin', path: '/admin/account', staleAccount: true});
  await button(page, 'Chỉnh sửa').click();
  await check(page.locator('#account-store-scope'), 'Giới hạn theo cửa hàng được giao').waitFor();
  await button(page.locator('#account-user-form'), 'Lưu tài khoản').click();
  await page.getByText('Tài khoản đã thay đổi. Hãy kiểm tra phiên bản mới và nhập lại thay đổi.', {exact: true}).waitFor();
  assert.equal(posts('/api/auth/users/17')[0].expectedVersion, 1);
  assert.equal(await check(page, 'Kiosk – Xem').isChecked(), true);
});

test('profile edits keep the draft fields and send the V3 concurrency checks', async t => {
  const api = await openPortal(t, {path: '/admin/store-workspace', actions: [['place:edit'], []]});
  const section = api.page.locator('#section-store-workspace');
  await button(section, 'Sửa hồ sơ').click();
  assert.equal(await button(section, 'Lưu hồ sơ').isDisabled(), true);
  await section.getByLabel('Tên cửa hàng', {exact: true}).fill('Tên mới');
  await section.getByLabel('Mô tả', {exact: true}).fill('');
  await section.getByLabel('Điện thoại', {exact: true}).fill('09876');
  await button(section, 'Lưu hồ sơ').click();
  await section.getByText('Đã lưu hồ sơ cửa hàng.', {exact: true}).waitFor();
  assert.deepEqual(api.posts(workspace + '/places/' + placeId), [{expectedRevision: 6, sourceHash: hash,
    value: {names: {vi: 'Tên mới'}, descriptions: {vi: null}, phone: '09876'}}]);
  assert.deepEqual(api.profileDraft, {
    ...draft, names: {...draft.names, vi: 'Tên mới'}, descriptions: {...draft.descriptions, vi: null}, phone: '09876'
  });
});

test('campaign actions target only eligible stores and send the selected action and revision', async t => {
  const {page, posts} = await openPortal(t, {
    path: '/admin/store-workspace', actions: [['campaign:submit', 'campaign:publish'], ['campaign:submit']]
  });
  await button(page, 'Tạo chiến dịch').click();
  assert.equal(await page.getByRole('textbox', {name: 'Mã tài nguyên', exact: true}).count(), 0);
  assert.equal(await check(page, 'Nội dung được tài trợ').count(), 0);
  await page.getByLabel('Tên chiến dịch').fill('Ưu đãi');
  await page.getByLabel('Bắt đầu').fill('2030-01-01T07:00');
  await page.getByLabel('Kết thúc').fill('2030-02-01T07:00');
  await button(page, 'Chọn tất cả cửa hàng được giao để gửi duyệt').click();
  assert.equal(await check(page, places[0].name).isChecked(), true);
  assert.equal(await check(page, places[1].name).isChecked(), true);
  assert.equal(await button(page, 'Tự đăng').isDisabled(), true);
  await button(page, 'Gửi duyệt').click();
  await page.getByText('Đã gửi chiến dịch để duyệt.', {exact: true}).waitFor();
  await button(page, 'Tạo chiến dịch').click();
  await page.getByLabel('Tên chiến dịch').fill('Tự đăng');
  await page.getByLabel('Bắt đầu').fill('2030-01-01T07:00');
  await page.getByLabel('Kết thúc').fill('2030-02-01T07:00');
  await button(page, 'Chọn tất cả cửa hàng được giao để tự đăng').click();
  assert.equal(await check(page, places[1].name).isChecked(), false);
  await button(page, 'Tự đăng').click();
  await page.getByText('Đã đăng chiến dịch.', {exact: true}).waitFor();
  assert.deepEqual(posts(workspace + '/campaigns').map(({id, expectedRevision, action, value}) =>
    ({id, expectedRevision, action, placeIds: value.placeIds})), [
    {id: null, expectedRevision: 0, action: 'submit', placeIds: [placeId, secondId]},
    {id: null, expectedRevision: 0, action: 'publish', placeIds: [placeId]}
  ]);
});

test('campaign replacement action eligibility covers previously published targets', async t => {
  const {page, posts} = await openPortal(t, {
    path: '/admin/store-workspace', actions: [['campaign:submit', 'campaign:publish'], ['campaign:submit']],
    campaign: {id: campaignId, revision: 3, status: 'pending', publishedRevision: 2,
      value: campaignValue, coveredPlaceIds: [placeId, secondId]}
  });
  await button(page, 'Sửa chiến dịch').click();
  assert.equal(await button(page, 'Tự đăng').count(), 0);
  await page.getByLabel('Tên chiến dịch').fill('Thay đổi');
  await button(page, 'Gửi duyệt').click();
  await page.getByText('Đã gửi chiến dịch để duyệt.', {exact: true}).waitFor();
  assert.deepEqual(posts(workspace + '/campaigns'), [{id: campaignId, expectedRevision: 3,
    value: {...campaignValue, name: 'Thay đổi'}, action: 'submit'}]);
});

for (const [publishError, message] of [
  [{code: 'STORE_CHANNEL_UNPUBLISHED'}, 'Kênh đã chọn chưa có bản phát hành bản đồ.'],
  [{code: 'STORE_NOT_PUBLISHED'}, 'Một cửa hàng chưa có mặt trên bản phát hành đang hoạt động của kênh đã chọn.'],
  [{error: 'Kênh đã chọn đang tắt hiển thị ưu đãi.'}, 'Kênh đã chọn đang tắt hiển thị ưu đãi.']
]) {
  test(`publish conflict keeps the campaign open and shows the cause beside its actions (${publishError.code ?? 'localized response'})`, async t => {
    const {page} = await openPortal(t, {path: '/admin/store-workspace', actions: [['campaign:publish'], []], publishError});
    await button(page, 'Tạo chiến dịch').click();
    await page.getByLabel('Tên chiến dịch').fill('Tự đăng');
    await page.getByLabel('Bắt đầu').fill('2030-01-01T07:00');
    await page.getByLabel('Kết thúc').fill('2030-02-01T07:00');
    await button(page, 'Chọn tất cả cửa hàng được giao').click();
    await button(page, 'Tự đăng').click();
    await page.locator('#section-store-workspace form').getByRole('status').getByText(message, {exact: true}).waitFor();
    assert.equal(await page.getByLabel('Tên chiến dịch').inputValue(), 'Tự đăng');
  });
}

for (const [action, label] of [['approve', 'Duyệt chiến dịch'], ['reject', 'Từ chối chiến dịch']]) {
  test(`reviewer can ${action} the pending campaign revision`, async t => {
    const {page, posts} = await openPortal(t, {role: 'admin', path: '/admin/store-workspace', review: true});
    await button(page, 'Xem chiến dịch').click();
    assert.equal(await page.getByLabel('Tên chiến dịch').inputValue(), campaignValue.name);
    await button(page, label).click();
    await button(page, label).waitFor({state: 'hidden'});
    assert.deepEqual(posts(workspace + '/campaigns/' + campaignId + '/review'), [{expectedRevision: 3, action}]);
  });
}
