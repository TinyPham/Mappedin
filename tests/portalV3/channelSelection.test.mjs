import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
import {getChromium} from '../e2e/wp02BrowserRuntime.mjs';

const browserEnabled=process.env.WP33_35_BROWSER_TEST==='1';

test('Portal V3 applies settings and targets all three channels from the admin UI',{skip:!browserEnabled},async t=>{
  const entry=fileURLToPath(new URL('../../src/admin/portalV3/portalView.js',import.meta.url));
  const {outputFiles}=await build({entryPoints:[entry],bundle:true,format:'esm',write:false});
  const browser=await getChromium().launch({channel:'chrome',headless:true});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  page.setDefaultTimeout(5000);
  const admin='/admin/v3';
  const configuration={revision:7,value:{galleryIntervalSeconds:10,commercial:true,types:[],fields:[],synonyms:[],locales:['vi']}};
  const campaign={id:'campaign',revision:1,value:{name:'Ưu đãi thử',startsAt:'2026-12-01T00:00:00Z',endsAt:'2026-12-30T00:00:00Z',channels:['web']}};
  const service={id:'service',revision:1,value:{names:{vi:'Dịch vụ thử'},kind:'parking',channels:['web']}};
  await page.route('http://portal.test/**',async route=>{
    const {pathname}=new URL(route.request().url());
    if(pathname==='/') return route.fulfill({contentType:'text/html',body:'<main></main>'});
    if(pathname==='/portalView.js') return route.fulfill({contentType:'text/javascript',body:outputFiles[0].text});
    return route.abort();
  });
  await page.goto('http://portal.test');
  await page.evaluate(async ({admin,configuration,campaign,service})=>{
    const {createPortalV3View}=await import('/portalView.js');
    window.calls=[];
    let mixed=true;
    const releases={web:[],kiosk:[],mobile:[]};
    const revisions={web:4,kiosk:7,mobile:3};
    window.portal=createPortalV3View({root:document.querySelector('main'),request:async(path,options)=>{
      const body=options?.body?JSON.parse(options.body):null;
      window.calls.push({path,body});
      if(path===admin+'/settings/web?scope=all') {
        if(body) mixed=false;
        return {...configuration,mixed,channelValues:[
          {channel:'web',galleryIntervalSeconds:10,commercial:true},
          {channel:'kiosk',galleryIntervalSeconds:22,commercial:false},
          {channel:'mobile',galleryIntervalSeconds:10,commercial:true}
        ]};
      }
      if(path===admin+'/settings/kiosk') return configuration;
      if(path.startsWith(admin+'/releases?')) {
        const target=new URLSearchParams(path.split('?')[1]).get('channel');
        return {head:{releaseId:null,revision:revisions[target]},releases:releases[target]};
      }
      if(path===admin+'/releases'&&body) {
        for(const key of Object.keys(releases)) releases[key].push({
          id:'release-'+key,digest:'digest-'+key,label:body.label,state:'candidate',
          expectedRevision:revisions[key],createdBy:'Tác giả'
        });
        return {};
      }
      if(path===admin+'/releases/release-web/approve') {
        for(const rows of Object.values(releases)) rows[0].state='approved';
        return {};
      }
      if(path.startsWith(admin+'/metrics?')) return {items:[]};
      if(path.startsWith(admin+'/bookings/')) return {items:[],nextOffset:null};
      if(path===admin+'/entities/campaign'&&body) campaign.value=body.value;
      if(path===admin+'/entities/service'&&body) service.value=body.value;
      if(path===admin+'/entities/campaign') return {items:[campaign]};
      if(path===admin+'/entities/service') return {items:[service]};
      return {items:[]};
    }});
    window.portal.open({site:'default',panel:'settings',channel:'kiosk'});
  },{admin,configuration,campaign,service});
  const channel=page.getByLabel('Kênh',{exact:true});
  const save=page.getByRole('button',{name:'Lưu cấu hình',exact:true});
  await channel.selectOption({label:'Tất cả'},{timeout:3000});
  await page.getByText(/Kiosk.*22/).waitFor();
  await save.click();
  assert.equal(await page.evaluate(()=>window.calls.filter(call=>call.body).length),0);
  await page.getByRole('checkbox',{name:/Xác nhận áp dụng/}).check();
  await page.getByLabel('Thời gian tự chuyển ảnh (giây)').fill('17');
  await save.click();
  assert.deepEqual(await page.evaluate(()=>window.calls.find(call=>call.body)),{
    path:`${admin}/settings/web?scope=all`,body:{expectedRevision:7,overwriteMixed:true,value:{...configuration.value,galleryIntervalSeconds:17}}
  });

  await page.getByRole('button',{name:'Phát hành',exact:true}).click();
  assert.equal(await channel.inputValue(),'all');
  await page.getByRole('link',{name:'Mở Kiosk'}).waitFor();
  await page.getByRole('link',{name:'Mở Website'}).waitFor();
  await page.getByRole('link',{name:'Mở Ứng dụng di động'}).waitFor();
  await page.getByLabel('Tên bản phát hành').first().fill('Phát hành ba kênh');
  await page.getByRole('button',{name:'Tạo bản chờ duyệt cho cả ba kênh'}).click();
  assert.deepEqual(await page.evaluate(path=>window.calls.find(call=>call.path===path&&call.body)?.body,`${admin}/releases`),
    {channel:'all',label:'Phát hành ba kênh',expectedRevisions:{web:4,kiosk:7,mobile:3}});
  const releaseTargets=['web','kiosk','mobile'].map(key=>({id:'release-'+key,digest:'digest-'+key}));
  for(const [caption,action] of [['Duyệt cả ba kênh','approve'],['Phát hành cả ba kênh','publish']]) {
    const submit=page.getByRole('button',{name:caption,exact:true});
    await submit.waitFor();
    const selects=submit.locator('..').getByRole('combobox');
    for(let i=0;i<releaseTargets.length;i++) await selects.nth(i).selectOption(releaseTargets[i].id);
    await submit.click();
    const path=`${admin}/releases/release-web/${action}`;
    assert.deepEqual(await page.evaluate(path=>window.calls.find(call=>call.path===path)?.body,path),
      {digest:'digest-web',targets:releaseTargets});
  }

  await page.getByRole('button',{name:'Đặt chỗ',exact:true}).click();
  await page.getByRole('heading',{name:'Ứng dụng di động',exact:true}).waitFor();
  assert.equal(await page.evaluate(path=>window.calls.filter(call=>call.path.startsWith(path)).length,`${admin}/bookings/`),3);

  await page.getByRole('button',{name:'Báo cáo tương tác',exact:true}).click();
  const report=page.getByRole('link',{name:'Tải báo cáo CSV'});
  await page.getByText('Chưa có lượt tương tác được chia sẻ.').waitFor();
  assert.equal(await report.getAttribute('href'),`/api${admin}/metrics?days=30&format=csv`);
  await channel.selectOption('mobile');
  await page.getByText('Chưa có lượt tương tác được chia sẻ.').waitFor();
  assert.equal(await report.getAttribute('href'),`/api${admin}/metrics?days=30&channel=mobile&format=csv`);
  await channel.selectOption('all');

  for(const {panel,record,item,kiosk} of [
    {panel:'Ưu đãi',record:'Ưu đãi thử',item:'campaign',kiosk:'Màn hình kiosk'},
    {panel:'Dịch vụ',record:'Dịch vụ thử',item:'service',kiosk:'Hiển thị trên Kiosk'}
  ]) {
    await page.getByRole('button',{name:panel,exact:true}).click();
    await channel.selectOption('kiosk');
    await page.getByText(`Chưa có ${panel.toLowerCase()}.`).waitFor();
    await channel.selectOption('all');
    const row=page.getByText(record,{exact:true});
    await row.waitFor();
    await row.locator('..').getByRole('button',{name:'Chỉnh sửa'}).click();
    const all=page.getByRole('checkbox',{name:'Tất cả',exact:true});
    assert.equal(await all.isChecked(),true);
    await page.getByRole('checkbox',{name:kiosk,exact:true}).uncheck();
    assert.equal(await all.evaluate(input=>input.indeterminate),true);
    await all.check();
    await page.getByRole('button',{name:'Lưu bản nháp',exact:true}).click();
    const written=await page.evaluate(path=>window.calls.find(call=>call.path===path&&call.body)?.body,`${admin}/entities/${item}`);
    assert.deepEqual(written?.value.channels,['web','kiosk','mobile']);
    await channel.selectOption('mobile');
    await row.waitFor();
    await channel.selectOption('all');
  }
});
