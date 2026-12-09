import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {getChromium} from '../e2e/wp02BrowserRuntime.mjs';

test('opening hours editor provides weekly presets and a Vietnam-time launch date',
  {skip:process.env.WP24_BROWSER_TEST!=='1'},async t=>{
  const bundle=await build({entryPoints:[fileURLToPath(new URL('../../src/admin/portalV3/openingHoursEditor.js',import.meta.url))],
    bundle:true,format:'esm',write:false});
  const browser=await getChromium().launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage({locale:'en-US',timezoneId:'America/Los_Angeles'});
  page.setDefaultTimeout(4000);
  await page.route('https://hours-fixture.test/**',route=>new URL(route.request().url()).pathname==='/editor.js'
    ? route.fulfill({contentType:'text/javascript',body:bundle.outputFiles[0].text})
    : route.fulfill({contentType:'text/html',body:'<main></main>'}));
  await page.goto('https://hours-fixture.test/');
  await page.evaluate(async()=>{
    window.mount=(await import('/editor.js')).mountOpeningHoursEditor;
    window.editor=window.mount(document.querySelector('main'));
  });
  const value=()=>page.evaluate(()=>window.editor.getValue());
  assert.equal(await value(),null);
  const mode=page.getByLabel('Loại lịch hoạt động');
  await mode.selectOption('always');
  assert.deepEqual(Object.values((await value()).weekly),Array.from({length:7},()=>[{open:'00:00',close:'24:00'}]));
  await mode.selectOption('daily');
  await page.getByLabel('Giờ mở hằng ngày').fill('8:00');
  await page.getByLabel('Giờ đóng hằng ngày').fill('17:00');
  await mode.selectOption('weekly');
  assert.deepEqual(Object.values((await value()).weekly),Array.from({length:7},()=>[{open:'08:00',close:'17:00'}]));
  await mode.selectOption('daily');
  const launch=page.getByRole('group',{name:/Khai trương từ/});
  await launch.getByLabel(/Ngày/).fill('15/01/2027');
  await launch.getByLabel(/Giờ/).fill('10:30');
  const saved=await value();
  assert.equal(saved.startsAt,'2027-01-15T03:30:00.000Z');
  assert.deepEqual(Object.values(saved.weekly),Array.from({length:7},()=>[{open:'08:00',close:'17:00'}]));
  const preview=page.getByRole('group',{name:'Thời điểm xem trước'});
  await preview.getByLabel(/Ngày/).fill('15/01/2027');
  await preview.getByLabel(/Giờ/).fill('10:29');
  await page.getByRole('button',{name:'Xem trạng thái'}).click();
  await page.getByText(/Đang đóng cửa.*10:30/).waitFor();
  await preview.getByLabel(/Giờ/).fill('10:30');
  await page.getByRole('button',{name:'Xem trạng thái'}).click();
  await page.getByText(/Đang mở cửa/).waitFor();
  await page.evaluate(saved=>{
    window.editor.dispose();
    window.editor=window.mount(document.querySelector('main'),{schedule:saved});
  },saved);
  assert.equal(await mode.inputValue(),'daily');
  assert.equal(await launch.getByLabel(/Ngày/).inputValue(),'15/01/2027');
  assert.deepEqual(await value(),saved);
  await page.evaluate(saved=>{
    window.editor.dispose();
    window.editor=window.mount(document.querySelector('main'),{schedule:{...saved,startsAt:'2027-01-15T03:30:15.123Z'}});
  },saved);
  assert.equal(await launch.getByLabel(/Giờ/).inputValue(),'10:30:15.123');
  assert.equal((await value()).startsAt,'2027-01-15T03:30:15.123Z');
  await launch.getByLabel(/Giờ/).fill('10:30');
  assert.equal((await value()).startsAt,'2027-01-15T03:30:00.000Z');
});
