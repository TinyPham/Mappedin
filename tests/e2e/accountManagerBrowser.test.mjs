import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { getChromium } from './wp02BrowserRuntime.mjs';

const origin = 'http://account-fixture.invalid';
const source = path => readFileSync(new URL('../..' + path, import.meta.url), 'utf8');
const transpile = path => ts.transpileModule(source(path), {compilerOptions:{target:ts.ScriptTarget.ES2020,module:ts.ModuleKind.ESNext}}).outputText;
const admin = {authenticated:true,username:'fixture-admin',role:'admin',authMode:'database',permissions:null,mustChangePassword:false,accountManagement:true};
const operator = {...admin,username:'fixture-operator',role:'operator',permissions:['kiosks:view'],accountManagement:false};
const capabilities = {stagingWorkflows:true,kioskWrites:true,legacyLocationWrites:true,portalV3:{siteId:'default'}};

async function fixture(t, initial, path, handler = () => undefined) {
  const browser = await getChromium().launch({headless:true,executablePath:process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const calls = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if(url.origin!==origin)return route.abort();
    const path=url.pathname;
    if(/^\/admin(?:\/[^/]+)?$/.test(path))return route.fulfill({contentType:'text/html; charset=utf-8',body:source('/main/html/admin.html')});
    if(path==='/main/css/admin.css')return route.fulfill({contentType:'text/css',body:source(path)});
    if(path==='/main/main-function/admin.ts'||path==='/backend/portalV3/openingHours.ts')return route.fulfill({contentType:'text/javascript',body:transpile(path)});
    if(/^\/src\/(?:admin|navigation|kiosk)\/[\w/-]+\.js$/.test(path))return route.fulfill({contentType:'text/javascript',body:source(path)});
    if(path.startsWith('/api/')) {
      const call={path,method:request.method(),body:request.postDataJSON()};calls.push(call);
      const custom=await handler(call);
      if(custom!==undefined)return route.fulfill({status:custom.status??200,json:custom.json??custom});
      if(path==='/api/auth/me')return route.fulfill({json:initial});
      if(path==='/api/init-data')return route.fulfill({json:{portalCapabilities:capabilities}});
      if(['/api/models','/api/admin/kiosks'].includes(path))return route.fulfill({json:[]});
      return route.fulfill({status:403,json:{error:'Unexpected fixture request'}});
    }
    return route.fulfill({status:404});
  });
  await page.goto(origin+path);
  return {page,calls,errors};
}
const nav=(page,section)=>page.locator(`.portal-nav [data-admin-section="${section}"]`);
const account=(page)=>page.locator('#section-account.active');

test('account manager creates, edits and resets an operator with revision binding', async t=>{
  const items=[];
  const {page,calls,errors}=await fixture(t,admin,'/admin/account',call=>{
    if(call.path==='/api/auth/users'&&call.method==='GET')return {items};
    if(call.path==='/api/auth/users'&&call.method==='POST'){
      items.push({id:'operator-1',username:call.body.username,role:'operator',isActive:true,tokenVersion:1,mustChangePassword:true,lastLoginAt:null,permissions:call.body.permissions});return {id:'operator-1'};
    }
    if(call.path==='/api/auth/users/operator-1'){
      Object.assign(items[0],{permissions:call.body.permissions,isActive:call.body.isActive,tokenVersion:2});return items[0];
    }
    if(call.path==='/api/auth/users/operator-1/reset-password'){items[0].tokenVersion=3;return items[0];}
  });
  await page.locator('#account-manager').waitFor({state:'visible'});
  const view=page.locator('#account-permissions input[value="assets:view"]');
  const create=page.locator('#account-permissions input[value="assets:create"]');
  await page.locator('#account-user-name').fill('fixture-new');
  assert.equal(await create.isDisabled(),true);
  await view.check();await create.check();await view.uncheck();assert.equal(await create.isChecked(),false);
  await view.check();await create.check();
  await page.locator('#account-user-password').fill('Temporary!12345');
  await page.locator('#account-user-form button[type=submit]').click();
  await page.locator('#account-users-body').getByText('fixture-new').waitFor();
  assert.deepEqual(calls.find(c=>c.path==='/api/auth/users'&&c.method==='POST').body,{username:'fixture-new',password:'Temporary!12345',permissions:['assets:view','assets:create']});
  assert.equal(await page.locator('#account-user-password').inputValue(),'');
  await page.locator('#account-users-body').getByRole('button',{name:'Chỉnh sửa'}).click();
  await page.locator('#account-user-active').uncheck();
  await page.locator('#account-user-form button[type=submit]').click();
  await page.locator('#account-users-body').getByText('Đã khóa').waitFor();
  assert.deepEqual(calls.find(c=>c.path==='/api/auth/users/operator-1').body,{expectedVersion:1,permissions:['assets:view','assets:create'],isActive:false});
  await page.locator('#account-reset-password').fill('Replacement!12345');
  await page.locator('#account-reset-form button[type=submit]').click();
  await page.waitForFunction(()=>document.querySelector('#account-manager-message').textContent.includes('Đã cập nhật'));
  assert.deepEqual(calls.find(c=>c.path.endsWith('/reset-password')).body,{expectedVersion:2,password:'Replacement!12345'});
  assert.equal(await page.locator('#account-reset-password').inputValue(),'');
  assert.deepEqual(errors,[]);
});

test('operator redirects unauthorized route, retains account and reads kiosks without writes',async t=>{
  const {page,calls,errors}=await fixture(t,operator,'/admin/assets');
  await page.locator('#section-kiosks.active').waitFor();
  assert.equal(new URL(page.url()).pathname,'/admin/kiosks');
  assert.equal(await nav(page,'assets').isVisible(),false);
  assert.equal(await nav(page,'account').isVisible(),true);
  assert.equal(await page.locator('#kiosk-save').isVisible(),false);
  assert.equal(await page.locator('#kiosk-new').isVisible(),false);
  assert.equal(await page.locator('[data-map-editor-link]').first().isVisible(),false);
  await nav(page,'account').click();await account(page).waitFor();
  assert.equal(await page.locator('#account-manager').isVisible(),false);
  assert.deepEqual(calls.map(c=>c.path).sort(),['/api/admin/kiosks','/api/auth/me','/api/init-data'].sort());
  assert.deepEqual(errors,[]);
});

test('kiosk form follows create-only and edit-only permissions', async t=>{
  const kiosk={kioskId:'K1',displayName:'Kiosk fixture',originType:'mappedinObject',originMappedinId:'map-1',
    floorId:null,latitude:null,longitude:null,heading:90,defaultZoom:19,isActive:true};
  const openFor=permission=>fixture(t,{...operator,permissions:['kiosks:view',`kiosks:${permission}`]},'/admin/kiosks',call=>{
    if(call.path==='/api/admin/kiosks')return [kiosk];
  });
  const {page:creator}=await openFor('create');
  await creator.locator('#kiosk-admin-list').getByText(kiosk.displayName).click();
  assert.equal(await creator.locator('#kiosk-display-name').isDisabled(),true);
  await creator.locator('#kiosk-new').click();
  assert.equal(await creator.locator('#kiosk-display-name').isEnabled(),true);
  assert.equal(await creator.locator('#kiosk-save').isVisible(),true);

  const {page:editor}=await openFor('edit');
  await editor.locator('#kiosk-admin-list').getByText(kiosk.displayName).click();
  assert.equal(await editor.locator('#kiosk-new').isVisible(),false);
  assert.equal(await editor.locator('#kiosk-display-name').isEnabled(),true);
  assert.equal(await editor.locator('#kiosk-save').isVisible(),true);
  assert.equal(await editor.locator('#kiosk-id').getAttribute('readonly'),'');
});

test('account manager shows and pages through an operator’s permission history', async t=>{
  const {page,calls,errors}=await fixture(t,admin,'/admin/account',call=>{
    if(call.path==='/api/auth/users')return {items:[
      {id:1,username:'fixture-admin',role:'admin',isActive:true},
      {id:2,username:'fixture-operator',role:'operator',isActive:true,tokenVersion:2,permissions:['assets:view','assets:edit']}
    ]};
    if(call.path==='/api/auth/users/2/permission-history') {
      const change={id:10,actorId:1,targetId:2,eventType:'change',occurredAt:'2026-11-28T04:00:00Z',
        beforePermissions:['assets:view','assets:create'],afterPermissions:['assets:view','assets:edit']};
      return calls.filter(entry=>entry.path===call.path).length===1
        ? {items:[change],nextBeforeId:10}
        : {items:[{...change,id:9,eventType:'initial',beforePermissions:[],afterPermissions:['assets:view','assets:create']}],nextBeforeId:null};
    }
  });
  await page.locator('#account-users-body').getByRole('button',{name:'Chỉnh sửa'}).click();
  await page.getByText('Lịch sử phân quyền',{exact:true}).click();
  const rows=page.locator('#account-history-body tr');
  await rows.first().getByText('Tài nguyên – Sửa').waitFor();
  assert.match(await rows.first().innerText(),/fixture-admin.*Tài nguyên – Sửa.*Tài nguyên – Tạo/s);
  await page.getByRole('button',{name:'Xem thêm'}).click();
  await rows.nth(1).getByText('Cấp quyền ban đầu').waitFor();
  assert.equal(await page.getByRole('button',{name:'Xem thêm'}).isVisible(),false);
  assert.deepEqual(errors,[]);
});

test('forced-password operator gets no bootstrap until password change; legacy opt-out hides account manager',async t=>{
  const {page,calls,errors}=await fixture(t,{...operator,mustChangePassword:true},'/admin/kiosks',call=>{
    if(call.path==='/api/auth/change-password')return operator;
  });
  await account(page).waitFor();
  assert.equal(await nav(page,'kiosks').isVisible(),false);
  assert.deepEqual(calls.map(c=>c.path),['/api/auth/me']);
  await page.locator('#current-password').fill('Temporary!12345');
  await page.locator('#new-password').fill('Replacement!12345');
  await page.locator('#confirm-password').fill('Replacement!12345');
  await page.locator('#change-password-form button[type=submit]').click();
  await nav(page,'kiosks').waitFor({state:'visible'});
  await page.waitForFunction(()=>document.querySelector('#change-password-message').textContent.includes('thành công'));
  assert.equal(await page.locator('#new-password').inputValue(),'');
  assert.equal(calls.filter(c=>c.path==='/api/auth/change-password').length,1);
  assert.deepEqual(errors,[]);
  const legacy=await fixture(t,{...admin,accountManagement:false},'/admin/account');
  await account(legacy.page).waitFor();
  assert.equal(await legacy.page.locator('#account-manager').isVisible(),false);
  assert.equal(await nav(legacy.page,'kiosks').isVisible(),true);
  assert.equal(legacy.calls.some(c=>c.path==='/api/auth/users'),false);
  assert.deepEqual(legacy.errors,[]);
});
