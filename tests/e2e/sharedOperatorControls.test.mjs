import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getChromium } from './wp02BrowserRuntime.mjs';

test('changing form intent refreshes controls and blocks mismatched submissions', async t => {
  const browser = await getChromium().launch({headless:true,executablePath:process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route('http://scope-fixture.invalid/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (['/scopedControls.js','/permissions.js'].includes(path)) {
      return route.fulfill({contentType:'text/javascript; charset=utf-8',body:readFileSync(new URL('../../src/admin/account'+path, import.meta.url),'utf8')});
    }
    return route.fulfill({contentType:'text/html; charset=utf-8',body:`
      <button type="button" id="kiosk-new">New kiosk</button>
      <form id="kiosk-admin-form" data-scope-action="create">
        <input id="kiosk-id">
        <button id="kiosk-save" type="submit">Save</button>
      </form>
      <div id="portal-v3-content">
        <nav class="portal-subnav"><button aria-current="page">Dịch vụ</button></nav>
        <form id="commerce" class="v3-edit-form" data-scope-action="create">
          <input>
          <button id="commerce-save" type="submit">Lưu bản nháp</button>
          <button id="component-disabled" type="button" disabled>Đóng</button>
        </form>
      </div>
      <script type="module">
        import { createScopedControls } from './scopedControls.js';
        const session={authenticated:true,role:'operator',permissions:[]};
        const scope=createScopedControls({getSession:()=>session});
        window.grant=action=>{
          session.permissions=['kiosks:view','services:view','places:view'];
          if(action) session.permissions.push('kiosks:'+action,'services:'+action);
          scope.refresh();
        };
        window.submitted = [];
        document.addEventListener('submit',event=>{
          window.submitted.push(event.target.id);
          event.preventDefault();
        });
      </script>`});
  });
  await page.goto('http://scope-fixture.invalid/');
  const forms = ['#kiosk-admin-form','#commerce'];
  const buttons = ['#kiosk-save','#commerce-save'];
  async function expectState(allowed) {
    for (const form of forms) {
      assert.equal(await page.locator(form).getAttribute('data-scope-readonly') === null, allowed, form);
    }
    for (const button of buttons) {
      assert.equal(await page.locator(button).getAttribute('data-scope-blocked') === null, allowed, button);
    }
    assert.equal(await page.locator('#component-disabled').isDisabled(), true);
  }
  const submit = () => page.evaluate(ids => {
    window.submitted = [];
    for (const id of ids) document.querySelector(id).requestSubmit();
    return window.submitted;
  },forms);
  await page.evaluate(() => window.grant('create'));
  await expectState(true);
  assert.deepEqual(await submit(), ['kiosk-admin-form','commerce']);
  await page.evaluate(ids => ids.forEach(id => { document.querySelector(id).dataset.scopeAction = 'edit'; }),forms);
  await expectState(false);
  assert.deepEqual(await submit(), []);
  await page.evaluate(() => window.grant('edit'));
  await expectState(true);
  assert.deepEqual(await submit(), ['kiosk-admin-form','commerce']);
  await page.evaluate(() => window.grant());
  await expectState(false);
  assert.deepEqual(await submit(), []);
});
