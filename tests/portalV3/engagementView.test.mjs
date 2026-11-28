import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {once} from 'node:events';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {getChromium} from '../e2e/wp02BrowserRuntime.mjs';

const require = createRequire(new URL('../../backend/package.json', import.meta.url));
const browserEnabled = process.env.WP38_WP40_BROWSER_TEST === '1';

test('operator can grant, simulate, revoke and delete a scoped synthetic subject', {skip: !browserEnabled}, async t => {
  require('ts-node').register({transpileOnly: true, project: fileURLToPath(new URL('../../backend/tsconfig.json', import.meta.url))});
  const express = require('express');
  const {createEngagementService} = require('./portalV3/engagementFixtures.ts');
  const {registerEngagementRoutes} = require('./portalV3/engagementRoutes.ts');
  const file = new URL('../../src/admin/portalV3/engagementView.js', import.meta.url);
  const source = await readFile(file, 'utf8');
  const rows = new Map();
  const key = (site, {partnerId, programId, subjectId = ''}) => `${site}/${partnerId}/${programId}/${subjectId}`;
  const store = {
    async create(site, row) {rows.set(key(site, row), row);},
    async list(site, scope) {return [...rows.entries()].filter(([id]) => id.startsWith(key(site, scope))).map(([, row]) => row);},
    async read(site, target) {return rows.get(key(site, target)) ?? null;},
    async change(site, target, _actorId, update) {
      const id = key(site, target);
      const {next, result} = update(rows.get(id) ?? null);
      if (next) rows.set(id, next);
      else rows.delete(id);
      return result;
    }
  };
  const app = express();
  app.use(express.json());
  registerEngagementRoutes(app, {enabled: () => true, service: createEngagementService({site: 'browser-fixture', store}),
    requireAdmin(req, _res, next) {
      Object.assign(req, {admin: {role: 'admin', sub: 'fixture-admin'}, adminAuthMode: 'database', adminAccount: {id: 17}});
      next();
    }});
  app.get('/', (_req, res) => res.type('html').send('<main id="engagement"></main>'));
  app.get('/engagementView.js', (_req, res) => res.type('js').send(source));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await getChromium().launch({channel: 'chrome', headless: true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin);
  await page.evaluate(async () => {
    const {mountEngagementView} = await import('/engagementView.js');
    window.closeEngagement = mountEngagementView(document.querySelector('#engagement'), {request: async (path, options) => {
      const response = await fetch(`/api${path}`, {...options, headers: {'Content-Type': 'application/json'}});
      const body = await response.json();
      if (!response.ok) throw new Error(body.error);
      return body;
    }});
  });
  const click = name => page.getByRole('button', {name, exact: true}).click();
  const status = page.getByRole('status');
  await click('Tạo hồ sơ mô phỏng');
  await status.getByText('Đã tạo hồ sơ mô phỏng.').waitFor();
  await click('Cấp đồng ý hội viên');
  await page.getByText('Quyền vào phòng chờ: Đủ điều kiện', {exact: true}).waitFor();
  await page.getByRole('checkbox', {name: 'Trong ứng dụng', exact: true}).check();
  await click('Lưu đồng ý nhận thông báo');
  await page.getByLabel('Quy tắc thông báo').selectOption('member-offer');
  await page.route(`${origin}/api/admin/v3/engagement-fixtures/**/campaigns`, async route => {
    const saved = await route.fetch();
    assert.equal(saved.status(), 200);
    await route.abort('failed');
  }, {times: 1});
  await click('Tạo thông báo mô phỏng');
  await page.locator('[role="status"].error').waitFor();
  await click('Tạo thông báo mô phỏng');
  await status.getByText('Đã lưu thông báo mô phỏng.').waitFor();
  assert.equal([...rows.values()][0].campaigns.length, 1);
  await click('Mô phỏng thất bại');
  await page.getByText('Mô phỏng thất bại', {exact: true}).waitFor();
  await click('Kiểm tra gửi trùng');
  await status.getByText('Thông báo này đã được mô phỏng.', {exact: true}).waitFor();
  await click('Thu hồi đồng ý hội viên');
  await page.getByText('Quyền vào phòng chờ: Chưa có đồng ý', {exact: true}).waitFor();
  await click('Ngừng nhận thông báo');
  await page.getByText(/^Đã ngừng nhận thông báo lúc/).waitFor();
  await page.getByLabel('Chương trình hội viên').selectOption('fixture-shuttle');
  await page.getByText('Chương trình chưa có hồ sơ mô phỏng.', {exact: true}).waitFor();
  await page.getByLabel('Chương trình hội viên').selectOption('fixture-lounge');
  await page.getByRole('checkbox', {name: 'Xác nhận xóa hồ sơ và lịch sử mô phỏng'}).check();
  await click('Xóa hồ sơ');
  await status.getByText('Đã xóa hồ sơ và lịch sử mô phỏng.').waitFor();
  assert.equal(rows.size, 0);
});
