import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {build} from 'esbuild';
import {getChromium} from '../e2e/wp02BrowserRuntime.mjs';

const origin='http://127.0.0.1';
const viewFile=fileURLToPath(new URL('../../src/admin/portalV3/partnerView.js',import.meta.url));
const place='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',proposal='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

test('trial editor sends a scoped patch with the version on screen and staff compare before acting',
  {skip:process.env.WP36_BROWSER_TEST!=='1'},async t=>{
    const {outputFiles}=await build({entryPoints:[viewFile],bundle:true,format:'esm',write:false});
    const browser=await getChromium().launch({
      executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true
    });
    t.after(()=>browser.close());
    const page=await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/*',route=>{
      const path=route.request().url();
      if(path===origin+'/')return route.fulfill({contentType:'text/html',body:'<main><div id="trial"></div><div id="admin"></div></main>'});
      if(path===origin+'/partnerView.js')return route.fulfill({contentType:'text/javascript',body:outputFiles[0].text});
      return route.abort();
    });
    await page.goto(origin);
    await page.evaluate(async ({place,proposal})=>{
      const {mountPartnerTrial,mountPartnerAdmin}=await import('/partnerView.js');
      const target={placeId:place,partnerId:'fixture-partner'};
      const item={proposal:{id:proposal,target,authorId:'trial-fixture',baseRevision:1,revision:2,state:'submitted'},
        payload:{kind:'description',value:{vi:'Đề xuất'}},baseChanged:true,canResubmit:false};
      const placeRow={id:place,name:'Địa điểm thử',revision:1,baseVersion:'a'.repeat(64),descriptions:{vi:'Nội dung mới',en:'Existing'},
        gallery:[],galleryEditable:true,legacyHours:null,schedule:null};
      window.calls=[];
      window.trial=mountPartnerTrial(document.querySelector('#trial'),{fetcher:async(path,options)=>{
        window.calls.push({path,options});
        return new Response(JSON.stringify(path.endsWith('/proposals')?item:{places:[placeRow],assetIds:[],items:[item]}));
      }});
      window.admin=mountPartnerAdmin(document.querySelector('#admin'),{places:[placeRow],request:async(path,options)=>{
        window.calls.push({path,options});
        if(path.endsWith('/access'))return {items:[]};
        if(path.endsWith('/proposals'))return {items:[item]};
        if(path.endsWith('/'+proposal))return {...item,authorInScope:true,independentReviewer:true,
          comparison:{base:{value:{vi:'Nội dung cũ'}},current:{revision:1,value:{vi:'Nội dung mới'}},baseConflict:'SOURCE_CHANGED'}};
        if(path.endsWith('/request-changes'))return {...item,reviewNote:'Đối chiếu nguồn mới'};
        throw new Error('Unexpected request '+path);
      }});
    },{place,proposal});
    const trial=page.locator('#trial'),admin=page.locator('#admin');
    await trial.getByLabel('Mã truy cập').fill('internal-code');
    await trial.getByRole('button',{name:'Truy cập',exact:true}).click();
    await trial.getByRole('button',{name:'Dùng nội dung để tạo đề xuất mới',exact:true}).click();
    assert.equal(await trial.getByLabel('Mô tả · en').inputValue(),'Existing');
    assert.equal(await trial.getByLabel('Mô tả · vi').inputValue(),'Đề xuất');
    await trial.getByRole('button',{name:'Gửi đề xuất',exact:true}).click();
    await admin.getByRole('button',{name:'Đối chiếu và xử lý',exact:true}).click();
    await admin.getByText('Dữ liệu nền đã đổi.',{exact:true}).waitFor();
    assert.match(await admin.locator('pre').first().textContent(),/Nội dung cũ/);
    assert.match(await admin.locator('pre').nth(1).textContent(),/Nội dung mới/);
    assert.equal(await admin.getByRole('button',{name:'Duyệt',exact:true}).count(),0);
    await admin.getByLabel('Ghi chú khi yêu cầu sửa hoặc từ chối').fill('Đối chiếu nguồn mới');
    await admin.getByRole('button',{name:'Yêu cầu sửa',exact:true}).click();
    const requests=await page.evaluate(()=>window.calls);
    const submit=requests.find(call=>call.path==='/api/partner/v3/trial/proposals');
    assert.deepEqual(JSON.parse(submit.options.body),{placeId:place,kind:'description',value:{vi:'Đề xuất'},
      expectedBaseRevision:1,expectedBaseVersion:'a'.repeat(64)});
    assert.equal(submit.options.credentials,'omit');
    assert.equal(submit.options.headers.Authorization,'Bearer internal-code');
    const rework=requests.find(call=>call.path.endsWith('/request-changes'));
    assert.deepEqual(JSON.parse(rework.options.body),{expectedRevision:2,note:'Đối chiếu nguồn mới'});
    await trial.getByRole('button',{name:'Đăng xuất',exact:true}).click();
    assert.equal(await trial.getByLabel('Mã truy cập').inputValue(),'');
    assert.deepEqual(errors,[]);
  });
