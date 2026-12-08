import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getChromium } from './wp02BrowserRuntime.mjs';

test('dashboard charts respect the selected period and discard data from an invalidated session', async t => {
  const browser = await getChromium().launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('https://dashboard-fixture.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/dashboardView.js') {
      const source = readFileSync(new URL('../../src/admin/dashboard/dashboardView.js', import.meta.url), 'utf8');
      return route.fulfill({ contentType: 'text/javascript', body: source });
    }
    if (path === '/admin.css') {
      const css = readFileSync(new URL('../../main/css/admin.css', import.meta.url), 'utf8');
      return route.fulfill({ contentType: 'text/css', body: css });
    }
    return route.fulfill({ contentType: 'text/html', body: '<link rel="stylesheet" href="/admin.css"><main class="portal-shell"></main>' });
  });
  await page.goto('https://dashboard-fixture.test/');
  await page.evaluate(async () => {
    const { createDashboardView } = await import('/dashboardView.js');
    window.calls = [];
    window.view = createDashboardView({
      root: document.querySelector('main'),
      async refreshBase() {},
      getSections({ days, channel }) {
        return [
          { id: 'metrics', title: 'Tương tác', async load() {
            window.calls.push([days, channel]);
            return { stats: [{ label: 'Lượt tương tác', value: days }], trend: [{label: '08/12', value: 2}] };
          } },
          { id: 'kiosks', title: 'Kiosk', async load() {
            window.calls.push('kiosk');
            if (window.paused) await new Promise(resolve => { window.resumeLoad = resolve; });
            return { stats: [{ label: 'Đã cấu hình', value: 3 }],
              distribution: [{label:'Bật',value:2},{label:'Tắt',value:1}] };
          } },
          { id: 'places', title: 'Hồ sơ địa điểm', async load() {
            return { stats: [{label:'Tổng hồ sơ',value:10}], bars: [{label:'Tầng 1',value:7},{label:'Tầng 2',value:3}] };
          } },
          { id: 'services', title: 'Dịch vụ', async load() {
            return { stats: [{label:'Bản nháp',value:5}], bars: [{label:'Website',value:5},{label:'Kiosk',value:2}] };
          } },
          { id: 'campaigns', title: 'Ưu đãi', async load() { return {stats:[{label:'Bản nháp',value:4}]}; } },
          { id: 'fault', title: 'Nguồn kết nối', async load() {
            window.calls.push('deferred');
            throw new Error('private details');
          } }
        ];
      }
    });
    await window.view.open();
  });
  assert.equal(await page.getByRole('heading', { name: 'Tương tác' }).count(), 1);
  await page.getByText('Xem dữ liệu biểu đồ').click();
  assert.equal(await page.getByRole('cell', { name: '08/12' }).count(), 1);
  assert.equal(await page.locator('.dashboard-donut-ring').isVisible(), true);
  assert.match(await page.locator('.dashboard-donut-ring').evaluate(node=>getComputedStyle(node).backgroundImage), /conic-gradient/);
  assert.equal(await page.locator('.dashboard-columns--cylinder').isVisible(), true);
  assert.equal(await page.locator('.dashboard-columns--cone').isVisible(), true);
  assert.equal(await page.getByRole('heading',{name:'Nguồn kết nối'}).isVisible(), false);
  assert.equal(await page.evaluate(() => window.calls.includes('deferred')), false);
  assert.equal(await page.getByRole('heading',{name:'Ưu đãi'}).isVisible(), false);
  await page.getByRole('navigation', {name: 'Chỉ số chính'}).getByRole('link',{name:/Ưu đãi/}).click();
  assert.equal(await page.getByRole('heading',{name:'Ưu đãi'}).isVisible(), true);
  await page.getByText('Phát hành và quản trị',{exact:true}).click();
  await page.getByText('Không tải được dữ liệu mục này.').waitFor();
  assert.equal(await page.getByText('Không tải được dữ liệu mục này.').count(), 1);
  assert.equal(await page.getByText('private details').count(), 0);
  assert.equal(await page.getByRole('navigation', {name: 'Chỉ số chính'}).getByRole('link',{name:/Kiosk/}).textContent(), 'Kiosk3');
  await page.getByLabel('Khoảng thời gian').selectOption('7');
  await page.getByLabel('Kênh tương tác').selectOption('kiosk');
  await page.waitForFunction(() => window.calls.some(call => call[0] === 7 && call[1] === 'kiosk'));
  assert.equal(await page.evaluate(() => window.calls.filter(call => call === 'kiosk').length), 1);
  await page.evaluate(async () => {
    window.paused = true;
    const reload = window.view.open();
    window.view.invalidate();
    window.resumeLoad();
    await reload;
  });
  assert.equal(await page.locator('main article').count(), 0);
});
