import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';
import {getChromium} from '../e2e/wp02BrowserRuntime.mjs';

const browserTest={skip:process.env.WP31_WP32_BROWSER_TEST!=='1'};

async function openProviderView(t,{restPull=false,hotel=false}={}) {
    const module=await readFile(new URL('../../src/admin/portalV3/providerView.js',import.meta.url),'utf8');
    const browser=await getChromium().launch({
      executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true
    });
    t.after(()=>browser.close());
    const page=await browser.newPage();
    page.setDefaultTimeout(5000);
    const origin='http://127.0.0.1';
    const pageErrors=[];
    page.on('pageerror',error=>pageErrors.push(error.message));
    await page.route('**/*',route=>{
      if(route.request().url()===origin+'/')return route.fulfill({contentType:'text/html',body:'<main><p role="status"></p><div id="provider"></div></main>'});
      if(route.request().url()===origin+'/providerView.js')return route.fulfill({contentType:'text/javascript',body:module});
      return route.abort();
    });
    await page.goto(origin);
    await page.evaluate(async ({restPull,hotel})=>{
      const {mountProviderView}=await import('/providerView.js');
      window.requests=[];
      const mapping={serviceId:'00000000-0000-4000-8000-000000000001',revision:1,serviceName:'Bãi đỗ fixture',
        kind:'parking',resourceKey:'floor-1',resourceName:'Tầng 1',providerKey:restPull?'east':null,
        externalCode:restPull?'P1':null,observations:[]};
      if(hotel){
        const day=offset=>new Date(Date.now()+offset*86400000).toISOString().slice(0,10);
        Object.assign(mapping,{kind:'hotel',serviceName:'Khách sạn fixture',resourceKey:'hotel',resourceName:'Phòng',
          providerKey:'sandbox',externalCode:'H1',observations:[
            {period:`${day(-2)}/${day(-1)}`,status:'stale',sequence:90},
            {period:`${day(0)}/${day(1)}`,status:'fresh',sequence:2}
          ]});
      }
      const profile=(key,name,revision,active,fixtureIngest)=>({revision,value:{key,name,active,
        transport:fixtureIngest?'fixture':'rest'},capabilities:{fixtureIngest},health:'unknown'});
      const profiles=[profile('sandbox','Nguồn fixture',3,true,true)];
      if(restPull)profiles.push(profile('east','Nguồn phía đông',7,true,true),
        profile('disabled','Nguồn đã tắt',8,false,true),profile('live','Nguồn REST',9,true,false));
      const pullJobs=new Map();
      let loseTimeoutResponse=true;
      const complete=job=>({...job,status:'completed',missingMappings:[],
        outcomes:[{row:1,eventId:`${job.runId}-event`,decision:'newer'}]});
      await mountProviderView({area:document.querySelector('#provider'),status:document.querySelector('[role=status]'),
        request:async(path,options)=>{
          const body=options?.body?JSON.parse(options.body):null;
          window.requests.push({path,method:options?.method,body});
          if(path.endsWith('/overview'))return {profiles,mappings:[mapping],runs:[],receipts:[],jobs:[]};
          if(path.endsWith('/mapping/preview'))return {digest:'fixture-digest',before:null,after:{providerKey:body.providerKey,code:body.externalCode}};
          if(path.endsWith('/mapping/apply')){
            Object.assign(mapping,{providerKey:body.mapping.providerKey,externalCode:body.mapping.externalCode,revision:2});
            return {};
          }
          if(restPull&&path.endsWith('/east/rest-pull')){
            const job={providerKey:'east',mode:'snapshot',runId:body.runId,attemptCount:1};
            if(body.scenario==='snapshot')return complete(job);
            if(body.scenario==='malformed')return {...job,status:'dead-letter',errorCode:'REST_PULL_INVALID_RESPONSE'};
            if(!pullJobs.has(body.runId))pullJobs.set(body.runId,{...job,status:'retry',errorCode:'REST_PULL_TIMEOUT',
              availableAt:new Date().toISOString()});
            if(loseTimeoutResponse){loseTimeoutResponse=false;throw Error('Mất phản hồi mô phỏng.');}
            return pullJobs.get(body.runId);
          }
          if(restPull&&path.endsWith('/east/reconcile')){
            const job=pullJobs.get(body.runId);
            if(job?.status!=='retry')throw Error('Unexpected retry');
            const result=complete({providerKey:job.providerKey,mode:job.mode,runId:job.runId,attemptCount:2});
            pullJobs.set(body.runId,result);
            return result;
          }
          if(path.endsWith('/sandbox/reconcile'))return {providerKey:'sandbox',mode:'snapshot',runId:body.runId,
            ...(body.events?{status:'retry',attemptCount:1,errorCode:'FIXTURE_RETRY',availableAt:new Date().toISOString()}:
              {status:'completed',attemptCount:2,missingMappings:[],outcomes:[{row:1,eventId:'fixture-event',decision:'newer'}]})};
          throw Error('Unexpected fixture route');
        }});
    },{restPull,hotel});
    return {page,pageErrors,requests:()=>page.evaluate(()=>window.requests)};
}

test('hotel fixture samples advance only the matching stay period and expose each period',browserTest,async t=>{
  const {page,pageErrors}=await openProviderView(t,{hotel:true});
  await page.getByRole('button',{name:'Tạo JSON mẫu',exact:true}).click();
  const [event]=JSON.parse(await page.getByLabel('JSON danh sách sự kiện').inputValue());
  assert.equal(event.sequence,3);
  const period=`${event.data.checkIn}/${event.data.checkOut}`;
  await page.locator('th').filter({hasText:'Kỳ lưu trú'}).waitFor();
  await page.getByText(period,{exact:true}).waitFor();
  await page.locator('tr').filter({hasText:'Quá hạn'}).getByText('90',{exact:true}).waitFor();
  assert.deepEqual(pageErrors,[]);
});

test('operator can exercise signed webhook and RabbitMQ delivery through the existing fixture queue',browserTest,async t=>{
  const {page,requests,pageErrors}=await openProviderView(t,{hotel:true});
  const protocol=page.getByLabel('Giao thức nhận giả lập',{exact:true});
  const scenario=page.getByLabel('Kịch bản nhận giả lập',{exact:true});
  const mode=page.getByLabel('Chế độ',{exact:true});
  const button=name=>page.getByRole('button',{name,exact:true});
  await protocol.selectOption('webhook');
  assert.equal(await mode.inputValue(),'events');
  assert.equal(await mode.isDisabled(),true);
  await scenario.selectOption('tampered');
  await button('Tạo JSON mẫu').click();
  await button('Đối chiếu fixture').click();
  await page.getByText('FIXTURE_RETRY',{exact:true}).first().waitFor();
  await protocol.selectOption('rabbitmq');
  await scenario.selectOption('retry-once');
  await button('Đối chiếu fixture').click();
  await page.waitForFunction(()=>window.requests.filter(row=>row.path.endsWith('/reconcile')).length===2);
  const [webhook,amqp]=(await requests()).filter(row=>row.path.endsWith('/reconcile')).map(row=>row.body);
  assert.deepEqual(webhook.transport,{protocol:'webhook',scenario:'tampered'});
  assert.deepEqual(amqp.transport,{protocol:'rabbitmq',scenario:'retry-once'});
  assert.equal(webhook.events.length,1);
  assert.equal(amqp.events.length,1);
  assert.notEqual(webhook.runId,amqp.runId);
  await protocol.selectOption('manual');
  assert.equal(await mode.isDisabled(),false);
  assert.deepEqual(pageErrors,[]);
});

test('provider view previews and applies a mapping, then resumes a submitted fixture by run ID',browserTest,async t=>{
    const {page,pageErrors,requests}=await openProviderView(t);
    const button=name=>page.getByRole('button',{name,exact:true});
    assert.equal(await button('Áp dụng mapping').isDisabled(),true);
    await page.getByLabel('Mã tài nguyên bên cung cấp').fill('P1');
    await button('Xem trước mapping').click();
    await page.getByText('Chưa gán → sandbox / P1',{exact:true}).waitFor();
    await button('Áp dụng mapping').click();
    await page.getByRole('status').getByText('Đã lưu mapping vào bản nháp.',{exact:true}).waitFor();
    await page.getByLabel('Chế độ',{exact:true}).selectOption('snapshot');
    await button('Tạo JSON mẫu').click();
    await button('Đối chiếu fixture').click();
    await page.getByText('FIXTURE_RETRY',{exact:true}).first().waitFor();
    await button('Kiểm tra / thử lại').click();
    await page.getByText('fixture-event',{exact:true}).waitFor();
    const calls=await requests();
    const apply=calls.find(row=>row.path.endsWith('/mapping/apply'));
    assert.equal(apply.body.digest,'fixture-digest');
    assert.equal(apply.body.mapping.externalCode,'P1');
    const [initial,retry]=calls.filter(row=>row.path.endsWith('/reconcile')).map(row=>row.body);
    assert.match(initial.runId,/^[\da-f-]{36}$/);
    assert.equal(initial.events[0].resourceId,'P1');
    assert.deepEqual(retry,{runId:initial.runId});
    assert.deepEqual(pageErrors,[]);
  });

test('provider view pulls fixture REST snapshots and handles timeout and malformed jobs',browserTest,async t=>{
    const {page,pageErrors,requests}=await openProviderView(t,{restPull:true});
    const pull=page.getByRole('group',{name:'Kéo bản chụp REST giả lập',exact:true});
    const source=pull.getByLabel('Nguồn kéo giả lập',{exact:true});
    const scenario=pull.getByLabel('Kịch bản REST giả lập',{exact:true});
    const submit=pull.getByRole('button',{name:'Kéo bản chụp',exact:true});
    const queue=page.locator('details').filter({has:page.getByText('Hàng đợi fixture',{exact:true})});
    const outcomes=page.locator('details').filter({has:page.getByText('Nhận và đối chiếu fixture',{exact:true})});
    const status=page.getByRole('status');

    await source.waitFor();
    assert.deepEqual(await source.locator('option').evaluateAll(options=>options.map(option=>option.value)),['sandbox','east']);
    assert.equal(await pull.locator('input, textarea').count(),0);
    await pull.getByText(/chỉ dùng fixture/i).waitFor();
    await pull.getByText('0 tài nguyên đã gán cho nguồn này.',{exact:true}).waitFor();
    await source.selectOption('east');
    await pull.getByText('1 tài nguyên đã gán cho nguồn này.',{exact:true}).waitFor();

    await submit.click();
    await outcomes.getByText('Bản chụp đã bao phủ tất cả tài nguyên được gán.',{exact:true}).waitFor();

    await scenario.selectOption('timeout');
    await submit.click();
    await status.getByText('Mất phản hồi mô phỏng.',{exact:true}).waitFor();
    await submit.click();
    const timeoutRow=queue.getByRole('row').filter({hasText:'REST_PULL_TIMEOUT'});
    await timeoutRow.getByText('Chờ thử lại',{exact:true}).waitFor();
    await outcomes.getByText('REST_PULL_TIMEOUT',{exact:true}).waitFor();
    const timeoutRunId=await timeoutRow.getByRole('cell').nth(1).textContent();
    await timeoutRow.getByRole('button',{name:'Mở lượt đối chiếu',exact:true}).click();
    await outcomes.getByText(`${timeoutRunId}-event`,{exact:true}).waitFor();
    await queue.getByRole('row').filter({hasText:timeoutRunId}).getByText('Đã hoàn tất',{exact:true}).waitFor();

    await scenario.selectOption('malformed');
    await submit.click();
    const malformedRow=queue.getByRole('row').filter({hasText:'REST_PULL_INVALID_RESPONSE'});
    await malformedRow.getByText('Dừng xử lý',{exact:true}).waitFor();
    await outcomes.getByText('REST_PULL_INVALID_RESPONSE',{exact:true}).waitFor();
    assert.equal(await malformedRow.getByRole('button').count(),0);
    assert.equal(await outcomes.getByRole('button',{name:'Kiểm tra / thử lại',exact:true}).count(),0);

    const calls=(await requests()).filter(row=>row.method==='POST');
    const [snapshot,timeout,retry,resume,malformed]=calls;
    assert.equal(calls.length,5);
    for(const [call,scenario] of [[snapshot,'snapshot'],[timeout,'timeout'],[malformed,'malformed']]){
      assert.equal(call.path,'/admin/v3/providers/east/rest-pull');
      assert.match(call.body.runId,/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);
      assert.deepEqual(call.body,{runId:call.body.runId,expectedRevision:7,scenario});
    }
    assert.equal(new Set([snapshot.body.runId,timeout.body.runId,malformed.body.runId]).size,3);
    assert.equal(timeout.body.runId,timeoutRunId);
    assert.deepEqual(retry,timeout);
    assert.deepEqual(resume,{path:'/admin/v3/providers/east/reconcile',method:'POST',body:{runId:timeoutRunId}});
    assert.deepEqual(pageErrors,[]);
  });
