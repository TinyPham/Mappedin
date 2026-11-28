import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {once} from 'node:events';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {isAbsolute,join,relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {connectStaging,protectedFingerprint,sql} from '../../scripts/wp05StagingSupport.mjs';
import {getChromium} from '../e2e/wp02BrowserRuntime.mjs';

assert.equal(process.env.PORTAL_V3_STAGING_TEST,'1','Explicit staging test opt-in required');
const workspace=fileURLToPath(new URL('../../',import.meta.url));
const require=createRequire(new URL('../../backend/package.json',import.meta.url));
const {createScryptPasswordHash}=require('./dist/auth/index.js');
const {createPortalV3Repository}=require('./dist/portalV3/repository.js');
const {loadPlaceContentState,writePlaceContentState}=require('./dist/places/placeContentRepository.js');
const {openPersistentAssetStore}=require('./dist/assets/persistentAssetStore.js');
const sharp=require('sharp');
const site=`fixture-${randomBytes(8).toString('hex')}`;
const port=Number(process.env.PORTAL_V3_TEST_PORT??3017);
assert.ok(Number.isInteger(port)&&port>=3007&&port<65536);
const origin=`http://127.0.0.2:${port}`;
const pool=await connectStaging();
const directory=await mkdtemp(join(tmpdir(),'portal-v3-staging-'));
const clientAccounts=[],assetIds=[];
let child,browser,initialFingerprint,initialBuildHash,evidence;
const buildHash=async()=>{
  const hash=createHash('sha256');
  for(const entry of ['admin','portal-v3','index']) {
    const body=await readFile(join(workspace,`dist/main/html/${entry}.html`),'utf8');
    hash.update(body);
    for(const match of body.matchAll(/(?:src|href)="(?:\.\.\/\.\.\/|\/)?(assets\/[\w.-]+)"/g)) {
      hash.update(await readFile(join(workspace,'dist',match[1])));
    }
  }
  return hash.digest('hex');
};
const scope=channel=>`/api/v1/sites/${site}/channels/${channel}`;
const viewer=channel=>`${origin}/viewer-v3?site=${site}&channel=${channel}`;
const admin='/api/admin/v3';
const testTitle=`Cửa hàng thử nghiệm ${site}`;
const withServices=process.env.PORTAL_V3_SERVICES_TEST==='1';
const extensions=process.env.PORTAL_V3_EXTENSIONS_TEST==='1';

async function stageUser(suffix) {
  const username=`${site}-${suffix}`, password=randomBytes(24).toString('base64url');
  clientAccounts.push(username);
  await pool.request().input('username',sql.NVarChar(100),username).input('hash',sql.NVarChar(500),createScryptPasswordHash(password)).query(`
    INSERT dbo.AdminUsers(Username,PasswordHash,Role,IsActive,TokenVersion,MustChangePassword) VALUES(@username,@hash,N'admin',1,1,0);`);
  return {username,password};
}
async function startHost() {
  child=fork(join(workspace,'scripts/wp05ServeStaging.mjs'),[],{cwd:workspace,windowsHide:true,silent:true,
    env:{...process.env,NODE_ENV:'development',JWT_ACCESS_SECRET:randomBytes(48).toString('hex'),ADMIN_PASSWORD_HASH:'',
      WP05_PORT:String(port),WP05_STAGING_WRITE:'1',WP06_STAGING_ENABLED:'1',WP05_OUTBOX_ENABLED:'0',WP19_STAGING_SCHEDULER:'0',
      WP11_ASSET_OBJECT_ROOT:directory,PORTAL_V3_STAGING:'1',PORTAL_V3_TEST_SITE:site,
      PORTAL_V3_PARTNER_TRIAL:extensions?'1':'0',PORTAL_V3_ENGAGEMENT_FIXTURES:extensions?'1':'0'}});
  child.stderr.on('data',line=>{
    const value=line.toString();
    if(value.includes('Portal V3 request failed')) process.stderr.write(value);
  });
  await new Promise((resolve,reject)=>{
    let output='';
    const timeout=setTimeout(()=>finish(Error('V3 fixture staging startup timeout')),20000);
    function fail(){finish(Error('V3 fixture staging host closed during startup'));}
    function data(chunk) {
      output=(output+chunk.toString()).slice(-4096);
      if(output.includes(`WP05 staging portal: ${origin}/admin/releases`)) finish();
    }
    function finish(error) {
      clearTimeout(timeout);child.stdout.off('data',data);child.stdout.resume();child.off('exit',fail);child.off('error',finish);
      error?reject(error):resolve();
    }
    child.stdout.on('data',data);child.once('exit',fail);child.once('error',finish);
  });
}
async function request(path,status,{session,body,headers={},binary=false,method=body?'POST':'GET'}={}) {
  const response=await fetch(origin+path,{method,headers:{origin,...(session?{cookie:session}:{}),...headers,
    ...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(25000)});
  let value;
  if(binary) value=Buffer.from(await response.arrayBuffer());
  else if(response.headers.get('content-type')?.includes('application/json')) value=await response.json();
  assert.equal(response.status,status,`${method} ${path}: ${response.status===status?'':value?.code??''} ${response.status===status?'':value?.error??''}`);
  return {value,response};
}
async function login(account) {
  const {response}=await request('/api/auth/login',200,{body:account});
  return response.headers.get('set-cookie').split(';')[0];
}
async function photo(session,verifier,color,cover=false) {
  const image=await sharp({create:{width:16,height:16,channels:3,background:color}}).png().toBuffer();
  const {value}=await request('/api/admin/asset-library/upload',200,{session,body:{assetId:null,expectedRevision:0,kind:'photo',
    label:`Ảnh ${site}`,originalFilename:'photo.png',licenseNote:'Ảnh màu tự tạo cho kiểm thử',image:`data:image/png;base64,${image.toString('base64')}`,
    idempotencyKey:randomUUID()}});
  assert.ok(value.assetId);assetIds.push(value.assetId);
  await request(`/api/admin/asset-library/${value.assetId}/revisions/${value.revision}/review`,200,{session:verifier,
    body:{decision:'approve',note:'Duyệt ảnh kiểm thử',expectedSha256:value.sha256,idempotencyKey:randomUUID()}});
  return {assetId:value.assetId.toLowerCase(),revision:value.revision,alt:{vi:`Ảnh ${color}`},cover};
}

async function cleanup() {
  const tx=pool.transaction();await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try {
    assert.match(site,/^fixture-[a-f0-9]{16}$/);
    await tx.request().input('site',sql.NVarChar(50),site).query(`
      IF DB_NAME()<>N'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL' OR DB_ID()=DB_ID(N'MappedIn3DModels') THROW 52300,'Invalid fixture DB',1;
      DELETE FROM dbo.ActiveReleases WHERE SiteId=@site;
      DELETE FROM dbo.ContentReleaseAssets WHERE SiteId=@site;
      DELETE FROM dbo.ContentReleases WHERE SiteId=@site;
      DELETE FROM dbo.ContentDrafts WHERE SiteId=@site;
      DELETE FROM dbo.AuditLogs WHERE SiteId=@site;
      DELETE FROM dbo.CampaignSuppressions WHERE SiteId=@site;
      IF OBJECT_ID(N'dbo.UsageMetrics',N'U') IS NOT NULL EXEC sys.sp_executesql
        N'DELETE FROM dbo.UsageMetrics WHERE SiteId=@site; DELETE FROM dbo.ServiceAvailability WHERE SiteId=@site;
          DELETE FROM dbo.AvailabilityEvents WHERE SiteId=@site; DELETE FROM dbo.ContentProposals WHERE SiteId=@site;',N'@site nvarchar(50)',@site;
      IF OBJECT_ID(N'dbo.Providers',N'U') IS NOT NULL EXEC sp_executesql
        N'DELETE FROM dbo.Providers WHERE SiteId=@site;',N'@site nvarchar(50)',@site;
      IF OBJECT_ID(N'dbo.ProviderSyncJobs',N'U') IS NOT NULL EXEC sp_executesql
        N'DELETE FROM dbo.ProviderSyncJobs WHERE SiteId=@site;',N'@site nvarchar(50)',@site;
      IF OBJECT_ID(N'dbo.ProviderEventReceipts',N'U') IS NOT NULL EXEC sp_executesql
        N'DELETE FROM dbo.ProviderEventReceipts WHERE SiteId=@site;',N'@site nvarchar(50)',@site;
      IF OBJECT_ID(N'dbo.ProviderSyncRuns',N'U') IS NOT NULL EXEC sp_executesql
        N'DELETE FROM dbo.ProviderSyncRuns WHERE SiteId=@site;',N'@site nvarchar(50)',@site;
      IF OBJECT_ID(N'dbo.BookingRequests',N'U') IS NOT NULL EXEC sp_executesql
        N'DELETE FROM dbo.BookingRequests WHERE SiteId=@site;',N'@site nvarchar(50)',@site;
      IF OBJECT_ID(N'dbo.PartnerProposals',N'U') IS NOT NULL EXEC sp_executesql
        N'DELETE FROM dbo.PartnerProposals WHERE SiteId=@site; DELETE FROM dbo.PartnerAccess WHERE SiteId=@site;',N'@site nvarchar(50)',@site;
      IF OBJECT_ID(N'dbo.EngagementTestSubjects',N'U') IS NOT NULL EXEC sp_executesql
        N'DELETE FROM dbo.EngagementTestSubjects WHERE SiteId=@site;',N'@site nvarchar(50)',@site;
      IF OBJECT_ID(N'dbo.ServiceTemplates',N'U') IS NOT NULL EXEC sp_executesql
        N'DELETE FROM dbo.ServiceTemplates WHERE SiteId=@site;',N'@site nvarchar(50)',@site;`);
    for(const asset of assetIds) await tx.request().input('id',sql.UniqueIdentifier,asset).query(`
      DELETE FROM dbo.ImageReviews WHERE AssetId=@id;
      DELETE FROM dbo.ImageVersions WHERE AssetId=@id;
      DELETE FROM dbo.ImageAssets WHERE AssetId=@id;`);
    for(const username of clientAccounts) await tx.request().input('username',sql.NVarChar(100),username)
      .query('DELETE FROM dbo.AdminUsers WHERE Username=@username;');
    await tx.commit();
  } catch(error) {await tx.rollback().catch(()=>{});throw error;}
}

async function verifyLegacyWriteOwnership() {
  const tx=pool.transaction();await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
  try {
    const [row]=(await tx.request().query(`SELECT TOP(1) p.PlaceId FROM dbo.PlaceRegistry p
      JOIN dbo.GeometryBindingVersions g ON g.PlaceId=p.PlaceId AND g.IsCurrent=1 AND g.VersionNo=1 AND g.ReleaseState=N'published'
      JOIN dbo.MapSources a ON a.SourceArtifactId=g.SourceArtifactId AND a.SourceKey=N'legacy-import:v1' AND a.IsPublished=1
      WHERE p.Lifecycle=N'published'
        AND (SELECT COUNT(*) FROM dbo.AreaInformation i WHERE i.AreaListID=p.LegacyAreaListID)<=1
        AND NOT EXISTS(SELECT 1 FROM dbo.PlaceContentOverrides v WHERE v.PlaceId=p.PlaceId)
        AND NOT EXISTS(SELECT 1 FROM dbo.ContentDrafts d WHERE d.SiteId=N'default' AND d.EntityType='place' AND d.EntityId=p.PlaceId)
      ORDER BY p.LegacyAreaListID;`)).recordset;
    assert.ok(row);
    const state=await loadPlaceContentState(tx,sql,row.PlaceId.toLowerCase(),'legacy-import:v1');
    await tx.request().input('id',sql.UniqueIdentifier,row.PlaceId).query(`INSERT dbo.ContentDrafts
      (SiteId,EntityType,EntityId,Revision,ContentJson,UpdatedBy) VALUES(N'default','place',@id,1,N'{}',N'test:rollback');`);
    await assert.rejects(writePlaceContentState(tx,sql,state,{overrides:{Phone:'000'},extended:state.extended,actor:site,
      changes:{Phone:'000'},expectedRevision:state.view.revision,expectedBaseHash:state.view.baseHash,
      expectedRegistryRevision:state.view.registryRevision}),{code:'V3_PLACE_OWNED'});
  } finally {await tx.rollback();}
}

try {
  initialFingerprint=await protectedFingerprint(pool);
  initialBuildHash=await buildHash();
  await verifyLegacyWriteOwnership();
  const [creatorAccount,reviewerAccount]=[await stageUser('editor'),await stageUser('reviewer')];
  await startHost();
  const initialPid=child.pid;
  const {value:health}=await request('/healthz',200);
  assert.equal(health.database,'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL');assert.equal(health.portalV3Site,site);
  assert.equal(health.legacyWrites,false);assert.equal(health.publicRuntime,false);
  await request(admin+'/places',401);
  const creator=await login(creatorAccount),reviewer=await login(reviewerAccount);
  if(extensions) {
    await request('/map-v3?portalContent=v3',401);
    await request('/map-v3?portalContent=v3',200,{session:creator});
    const kiosks=(await request('/api/admin/kiosks',200,{session:creator})).value;
    const kiosk=kiosks.find(row=>row.isActive);
    assert.ok(kiosk?.kioskId);
    const kioskPath=`/kiosk/${encodeURIComponent(kiosk.kioskId)}?portalContent=v3`;
    await request(kioskPath,401);
    await request(kioskPath,200,{session:creator});
    const config=(await request(`/api/kiosks/${encodeURIComponent(kiosk.kioskId)}/config`,200,{session:creator})).value;
    assert.equal(config.kioskId,kiosk.kioskId);
  }
  const anonymous=async(channel,path,status=200,options)=> (await request(scope(channel)+path,status,options)).value;
  const command=async(path,body,status=200,session=creator)=> (await request(admin+path,status,{body,session})).value;
  assert.equal((await anonymous('web','/bootstrap')).releaseId,null);
  await anonymous('web','/places',404);

  const duplicates=(await pool.request().query(`SELECT TOP(1) MappedinID FROM dbo.AreaList WHERE NULLIF(LTRIM(RTRIM(MappedinID)),N'') IS NOT NULL
    GROUP BY MappedinID HAVING COUNT(*)>1 ORDER BY MappedinID;`)).recordset[0];
  assert.ok(duplicates?.MappedinID);
  const duplicate=(await request(`${admin}/places?${new URLSearchParams({q:duplicates.MappedinID.trim()})}`,200,{session:creator})).value.items
    .filter(place=>place.mappedinId===duplicates.MappedinID.trim());
  assert.ok(duplicate.length>=2);
  assert.equal(new Set(duplicate.map(place=>place.legacyAreaId)).size,duplicate.length);
  const [first,second]=duplicate;
  const getPlace=async id=>(await request(`${admin}/places/${id}`,200,{session:creator})).value;
  const original=await getPlace(first.id), unaffected=await getPlace(second.id);
  await command('/entities/place',{id:first.id,expectedRevision:0,sourceHash:original.sourceHash,value:{names:{vi:'Cửa ra vào sảnh A1 kiểm thử'}}});
  assert.equal((await getPlace(second.id)).place.names.vi,unaffected.place.names.vi);
  assert.equal((await command('/entities/place',{id:first.id,expectedRevision:0,sourceHash:original.sourceHash,value:{active:false}},409)).code,'REVISION_CHANGED');
  const picker=(await request(`${admin}/places?picker=true`,200,{session:creator})).value;
  assert.ok(picker.items.length>=2400);

  const gallery=[];
  for(const color of ['red','green','blue']) gallery.push(await photo(creator,reviewer,color,color==='green'));
  const hiddenPhoto=await photo(creator,reviewer,'black');
  await anonymous('web',`/media/${hiddenPhoto.assetId}/1`,404);
  const schedule={weekly:Object.fromEntries(['mon','tue','wed','thu','fri','sat','sun'].map(key=>[key,[{open:'00:00',close:'24:00'}]]))};
  const shop=await command('/entities/place',{expectedRevision:0,value:{names:{vi:testTitle,en:'Fixture shop'},descriptions:{vi:'Mô tả đã duyệt'},
    type:'shop',gallery,schedule,synonyms:['cà phê quà tặng']}});
  const webSettings=(await request(`${admin}/settings/web`,200,{session:creator})).value;
  await command('/settings/web',{expectedRevision:0,value:{...webSettings.value,galleryIntervalSeconds:3,
    fields:[{key:'counter',label:'Số quầy',kind:'number',types:['shop'],required:false,public:true}],
    synonyms:[{term:'cà phê quà tặng',aliases:['gift coffee']}]}});
  const kioskSettings=(await request(`${admin}/settings/kiosk`,200,{session:creator})).value;
  assert.equal(kioskSettings.value.fields[0].key,'counter');
  assert.equal(kioskSettings.value.galleryIntervalSeconds,10);
  await command('/entities/place',{id:shop.id,expectedRevision:1,value:{extras:{counter:4}}});
  const partner=await command('/entities/partner',{expectedRevision:0,value:{name:'Đối tác V3',brand:'Thương hiệu V3',internalContact:'private-fixture',
    placeIds:extensions?[shop.id,first.id]:[shop.id],active:true}});
  const startsAt=new Date(Date.now()-60000).toISOString(),endsAt=new Date(Date.now()+15*60000).toISOString();
  const campaign=await command('/entities/campaign',{expectedRevision:0,value:{name:'Ưu đãi V3',kind:'sale',startsAt,endsAt,
    placeIds:[shop.id],channels:['web'],priority:5,sponsored:true,enabled:true,asset:{assetId:gallery[0].assetId,revision:1}}});
  const parkingName='Nhà để xe tầng thử';

  browser=await getChromium().launch({executablePath:process.env.CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
  const context=await browser.newContext();
  await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
  const page=await context.newPage();page.setDefaultTimeout(20000);
  await page.goto(`${origin}/admin/place-management?place=${shop.id}`);
  await page.locator('#admin-login-username').fill(creatorAccount.username);
  await page.locator('#admin-login-password').fill(creatorAccount.password);
  await page.locator('#admin-login-submit').click();
  await page.getByRole('heading',{name:testTitle}).waitFor();
  await page.getByRole('textbox',{name:'Mô tả · Tiếng Việt'}).fill('Mô tả cập nhật từ Portal');
  await page.getByRole('button',{name:'Lưu bản nháp',exact:true}).click();
  await page.getByText('Đã lưu bản nháp phiên bản 3.').waitFor();
  if(extensions) {
    const staleCsv=`place_id,description_vi\n${first.id},Mô tả thay khi nhập\n`;
    const preview=await command('/place-import/preview',{csv:staleCsv});
    assert.equal(preview.ready,true);assert.equal(preview.rows[0].revision,1);
    const before=await getPlace(first.id);
    await command('/entities/place',{id:first.id,expectedRevision:1,sourceHash:before.sourceHash,value:{phone:'028000000'}});
    assert.equal((await command('/place-import/apply',{csv:staleCsv,digest:preview.digest},409)).code,'IMPORT_PREVIEW_CHANGED');
    const badCsv=`place_id,name_vi\n,Không được tạo nếu cả tệp có lỗi\n${randomUUID()},Không tồn tại\n`;
    const bad=await command('/place-import/preview',{csv:badCsv});assert.equal(bad.ready,false);assert.match(bad.rows[1].issue,/Không tìm thấy/);
    await command('/place-import/apply',{csv:badCsv,digest:bad.digest},409);
    const csv=`place_id,name_vi,description_vi\n,Quầy nhập hàng loạt,Quầy dịch vụ\n`;
    await page.getByText('Nhập nhiều hồ sơ từ CSV',{exact:true}).click();
    await page.getByLabel('Chọn tệp CSV').setInputFiles({name:'ho-so.csv',mimeType:'text/csv',buffer:Buffer.from(csv)});
    await page.getByRole('button',{name:'Xem trước tệp'}).click();
    await page.getByText('Hợp lệ',{exact:true}).waitFor();
    await page.getByRole('button',{name:'Áp dụng vào bản nháp'}).click();
    await page.getByText('Đã lưu 1 hồ sơ vào bản nháp.').waitFor();
    assert.equal((await command('/place-import/preview',{csv})).ready,false);
    const imported=(await request(`${admin}/places?${new URLSearchParams({q:'Quầy nhập hàng loạt'})}`,200,{session:creator})).value;
    assert.equal(imported.items.filter(item=>item.name==='Quầy nhập hàng loạt').length,1);
    const proposedSchedule={weekly:{mon:[{open:'08:00',close:'19:00'}]}};
    const requestProposal={partnerId:partner.id,placeId:first.id,schedule:proposedSchedule};
    await command('/place-proposals',{...requestProposal,placeId:second.id},403);
    const {proposal:stale}=await command('/place-proposals',requestProposal,201);
    await command('/entities/place',{id:first.id,expectedRevision:2,sourceHash:before.sourceHash,value:{phone:'028000001'}});
    assert.equal((await command(`/place-proposals/${stale.id}/approve`,{expectedRevision:stale.revision},409,reviewer)).code,'BASE_CHANGED');
    const {proposal:submitted}=await command('/place-proposals',requestProposal,201);
    await command(`/place-proposals/${submitted.id}/approve`,{expectedRevision:submitted.revision},403,creator);
    const {proposal:approved}=await command(`/place-proposals/${submitted.id}/approve`,{expectedRevision:submitted.revision},200,reviewer);
    const {proposal:applied}=await command(`/place-proposals/${submitted.id}/apply`,{expectedRevision:approved.revision},200,reviewer);
    assert.equal(applied.state,'applied');
    assert.deepEqual((await getPlace(first.id)).place.schedule.weekly,proposedSchedule.weekly);
    assert.equal((await request(`${admin}/place-proposals?partnerId=${partner.id}`,200,{session:creator})).value.items.length,2);

    const trialPath='/api/partner/v3/trial',target='/partner-trial';
    await request(trialPath,401);
    const partnerB=await command('/entities/partner',{expectedRevision:0,value:{name:'Đối tác thử B',brand:'Thử B',placeIds:[second.id],active:true}});
    const grant=await command(`${target}/access`,{partnerId:partner.id,placeIds:[first.id],assetIds:[gallery[0].assetId]},201);
    const grantB=await command(`${target}/access`,{partnerId:partnerB.id,placeIds:[second.id],assetIds:[]},201);
    const headers={authorization:`Bearer ${grant.token}`},headersB={authorization:`Bearer ${grantB.token}`};
    const trial=(await request(trialPath,200,{headers})).value;
    const [trialPlace]=trial.places;assert.deepEqual(trial.places.map(place=>place.id),[first.id]);
    const partnerChange={placeId:first.id,kind:'description',value:{vi:'Mô tả đề xuất bởi đối tác thử'},
      expectedBaseRevision:trialPlace.revision,expectedBaseVersion:trialPlace.baseVersion};
    await request(trialPath+'/proposals',403,{headers:headersB,body:partnerChange});
    const proposed=(await request(trialPath+'/proposals',201,{headers,body:partnerChange})).value.proposal;
    const compare=(await request(`${admin}${target}/proposals/${proposed.id}`,200,{session:reviewer})).value;
    assert.equal(compare.comparison.baseConflict,null);assert.equal(compare.authorInScope,true);
    await command(`${target}/proposals/${proposed.id}/approve`,{expectedRevision:proposed.revision},403,creator);
    const reviewed=(await command(`${target}/proposals/${proposed.id}/approve`,{expectedRevision:proposed.revision},200,reviewer)).proposal;
    const partnerProposalPath=`${target}/proposals/${proposed.id}`;
    const publishAt=Date.now()+10000;
    await request(admin+partnerProposalPath+'/schedule',401,{body:{expectedRevision:reviewed.revision,publishAt}});
    await command(partnerProposalPath+'/schedule',{expectedRevision:reviewed.revision,publishAt:Date.now()-1000},400,reviewer);
    const scheduled=(await command(partnerProposalPath+'/schedule',{expectedRevision:reviewed.revision,publishAt},200,reviewer)).proposal;
    assert.equal(scheduled.state,'scheduled');assert.equal(scheduled.publishAt,publishAt);
    const early=await command(partnerProposalPath+'/apply',{expectedRevision:scheduled.revision},409,reviewer);
    assert.equal(early.code,'NOT_DUE');
    assert.notEqual((await getPlace(first.id)).place.descriptions?.vi,partnerChange.value.vi);
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,publishAt-Date.now()+200)));
    const changed=(await command(partnerProposalPath+'/apply',{expectedRevision:scheduled.revision},200,reviewer)).proposal;
    assert.equal(changed.state,'applied');assert.equal((await getPlace(first.id)).place.descriptions.vi,partnerChange.value.vi);
    await command(`${target}/access/${grant.id}/revoke`,{expectedRevision:grant.revision});
    await request(trialPath,403,{headers});
    assert.deepEqual((await request(trialPath,200,{headers:headersB})).value.places.map(place=>place.id),[second.id]);

    await page.getByLabel('Quản lý nội dung và phát hành').getByRole('button',{name:'Hội viên và thông báo',exact:true}).click();
    await page.getByRole('button',{name:'Tạo hồ sơ mô phỏng',exact:true}).waitFor();
    const subjects='/engagement-fixtures/fixture-lounge/lounge-access/subjects';
    await request(admin+subjects,401,{body:{}});
    const subject=await command(subjects,{},201),member=`${subjects}/${subject.subjectId}`;
    const expiresAt=Date.now()+600000;
    const membership=await command(member+'/membership',{action:'grant',expectedRevision:subject.revision,expiresAt});
    assert.equal(membership.membership.eligibility.eligible,true);
    await request(`${admin}/engagement-fixtures/fixture-shuttle/shuttle-access/subjects/${subject.subjectId}`,404,{session:creator});
    const eventId=randomUUID(),delivery=`${member}/campaigns/${eventId}/deliver`;
    const preferences=await command(member+'/preferences',{expectedRevision:membership.revision,optedIn:true,channels:['push'],flightContext:false,expiresAt});
    assert.equal(preferences.preferences.status,'opted-in');
    await command(member+'/campaigns',{eventId,ruleId:'member-offer',channel:'push',expiresAt});
    const delivered=await command(delivery,{outcome:'success'});assert.equal(delivered.campaign.status,'simulated-delivered');
    assert.equal((await command(delivery,{outcome:'failure'})).reason,'duplicate');
    const optedOut=await command(member+'/preferences',{expectedRevision:delivered.subject.revision,optedIn:false});
    const blockedId=randomUUID();
    const queued=await command(member+'/campaigns',{eventId:blockedId,ruleId:'member-offer',channel:'push',expiresAt});
    assert.ok(queued.subject.revision>optedOut.revision);
    assert.equal((await command(`${member}/campaigns/${blockedId}/deliver`,{outcome:'success'})).reason,'no-consent');
    await command(member+'/delete',{expectedRevision:queued.subject.revision});
    await request(admin+member,404,{session:creator});
  }
  let parking,hotel,hotelLobby;
  if(withServices) {
    await page.getByLabel('Quản lý nội dung và phát hành').getByRole('button',{name:'Dịch vụ',exact:true}).click();
    await page.getByRole('button',{name:'Thêm dịch vụ',exact:true}).click();
    if(extensions) {
      await page.getByRole('combobox',{name:'Mẫu dịch vụ'}).selectOption('parking');
      await page.getByRole('button',{name:'Áp dụng mẫu',exact:true}).click();
      assert.equal(await page.getByRole('textbox',{name:'Mã loại dịch vụ'}).inputValue(),'parking');
    }
    await page.getByRole('textbox',{name:'Tên dịch vụ · Tiếng Việt'}).fill(parkingName);
    const resource=page.locator('details.v3-details').filter({hasText:'Tầng, khu vực và tài nguyên'});
    await resource.locator('summary').click();
    await resource.getByRole('button',{name:'Thêm dòng'}).click();
    await resource.getByRole('textbox',{name:'Mã tài nguyên',exact:true}).fill('p1');
    await resource.getByRole('textbox',{name:'Tên hiển thị'}).fill('Tầng P1');
    await resource.getByRole('spinbutton',{name:'Sức chứa thiết kế'}).fill('120');
    await resource.getByRole('textbox',{name:'Mã nguồn kết nối'}).fill('parking-sandbox');
    await resource.getByRole('textbox',{name:'Mã bên cung cấp'}).fill('provider-private-p1');
    const link=page.locator('details.v3-details').filter({hasText:'Liên kết dịch vụ'});
    await link.locator('summary').click();await link.getByRole('button',{name:'Thêm dòng'}).click();
    await link.getByRole('textbox',{name:'Mã liên kết'}).fill('booking');
    await link.getByRole('textbox',{name:'Nhãn nút'}).fill('Đặt chỗ tại đối tác');
    await link.getByRole('combobox',{name:'Hành động'}).selectOption('external-booking');
    await link.getByRole('textbox',{name:'Địa chỉ HTTPS'}).fill('https://example.test/booking');
    await page.getByRole('button',{name:'Lưu bản nháp',exact:true}).click();
    await page.getByText(parkingName,{exact:true}).waitFor();
    parking=(await request(`${admin}/entities/service`,200,{session:creator})).value.items.find(row=>row.value.names.vi===parkingName);
    assert.ok(parking);assert.equal(parking.revision,1);
    assert.deepEqual(parking.value.placeIds,[]);
    await anonymous('web','/services',404);
    if(extensions) {
      const event={providerId:'parking-sandbox',eventId:randomUUID(),serviceId:parking.id,resourceKey:'p1',
        sequence:4,observedAt:new Date().toISOString(),kind:'parking',data:{total:120,occupied:70,available:50}};
      const profile={key:event.providerId,name:'Nguồn bãi đỗ',transport:'fixture',secretRef:null,active:true};
      await request(admin+'/providers',401,{body:{expectedRevision:0,value:profile}});
      assert.equal((await command('/providers',{expectedRevision:0,value:profile})).revision,1);
      await command('/providers',{expectedRevision:0,value:profile},409);
      await request(admin+'/providers/overview',401);
      const mapping={serviceId:parking.id,resourceKey:'p1',providerKey:event.providerId,
        externalCode:'provider-private-p1-mapped',expectedRevision:1};
      await request(admin+'/providers/mapping/preview',401,{body:mapping});
      const preview=await command('/providers/mapping/preview',mapping,200);
      assert.equal(preview.after.code,mapping.externalCode);
      await command('/providers/mapping/apply',{mapping,digest:preview.digest},200);
      await command('/providers/mapping/apply',{mapping,digest:preview.digest},409);
      const configured=(await request(admin+'/providers/overview',200,{session:creator})).value;
      assert.equal(configured.mappings.find(row=>row.resourceKey==='p1').externalCode,mapping.externalCode);
      await page.getByLabel('Quản lý nội dung và phát hành').getByRole('button',{name:'Nguồn kết nối',exact:true}).click();
      await page.getByText('Mapping mã ngoài → tài nguyên',{exact:true}).waitFor();
      assert.equal(new URL(page.url()).searchParams.get('panel'),'providers');
      await page.reload();
      await page.getByText('Mapping mã ngoài → tài nguyên',{exact:true}).waitFor();
      await page.goBack();
      await page.getByText(parkingName,{exact:true}).waitFor();
      await page.goForward();
      await page.getByText('Mapping mã ngoài → tài nguyên',{exact:true}).waitFor();
      await request(admin+'/availability/events',401,{body:event});
      assert.equal((await command('/availability/events',event,202)).decision,'newer');
      const overview=(await request(admin+'/providers',200,{session:creator})).value;
      assert.equal(overview.profiles[0].value.key,event.providerId);
      assert.equal(overview.mappings.find(row=>row.resourceKey==='p1').observations[0].status,'fresh');
      assert.equal(overview.mappings.find(row=>row.resourceKey==='p1').observations[0].sequence,4);
      assert.equal((await command('/providers',{expectedRevision:1,value:{...profile,active:false}})).revision,2);
      await command('/availability/events',{...event,eventId:randomUUID(),sequence:5},409);
      await command('/providers',{expectedRevision:2,value:profile});
      assert.equal((await command('/availability/events',event,202)).decision,'duplicate');
      assert.equal((await command('/availability/events',{...event,eventId:randomUUID(),sequence:3},202)).decision,'out-of-order');
      await command('/availability/events',{...event,providerId:'no-mapping',eventId:randomUUID()},409);
      const reconcile=`/providers/${event.providerId}/reconcile`,runId=randomUUID();
      const fixtureEvent={schemaVersion:1,eventId:randomUUID(),resourceId:mapping.externalCode,
        observedAt:new Date().toISOString(),sequence:6,kind:'parking',data:event.data};
      const run=await command(reconcile,{runId,mode:'snapshot',events:[fixtureEvent]},202);
      assert.equal(run.runId,runId);assert.equal(run.status,'completed');assert.equal(run.attemptCount,1);
      assert.equal(run.outcomes[0].decision,'gap');assert.equal(run.outcomes[0].missingSequences,1);
      const replay=await command(reconcile,{runId},202);
      assert.deepEqual(replay.outcomes,run.outcomes);assert.equal(replay.attemptCount,1);
      await command(reconcile,{runId,mode:'snapshot',events:[{...fixtureEvent,eventId:randomUUID()}]},409);

      const pullProvider='parking-rest-fixture';
      await command('/providers',{expectedRevision:0,value:{key:pullProvider,name:'REST giả lập bãi đỗ',transport:'fixture',secretRef:null,active:true}});
      const pullParking=await command('/entities/service',{expectedRevision:0,value:{kind:'parking',names:{vi:'Tầng dùng kéo REST'},
        placeIds:[],resources:[{key:'pull-floor',kind:'floor',label:'Tầng REST',externalRef:{providerKey:pullProvider,code:'pull-only-floor'}}],
        actions:[],channels:['mobile'],active:true}});
      const pullPath=`/providers/${pullProvider}/rest-pull`,resumePull=`/providers/${pullProvider}/reconcile`;
      const pullBody={runId:randomUUID(),scenario:'timeout',expectedRevision:1};
      await request(admin+pullPath,401,{body:pullBody});
      await command(pullPath,{...pullBody,url:'https://example.test'},400);
      await command(pullPath,{...pullBody,expectedRevision:2},409);
      const timedOut=await command(pullPath,pullBody,202);
      assert.equal(timedOut.status,'retry');assert.equal(timedOut.errorCode,'REST_PULL_TIMEOUT');
      const waiting=Math.max(0,Date.parse(timedOut.availableAt)-Date.now());
      assert.ok(waiting<5000);
      if(waiting>0)await new Promise(resolve=>setTimeout(resolve,waiting+100));
      const pulled=await command(resumePull,{runId:pullBody.runId},202);
      assert.equal(pulled.status,'completed');assert.equal(pulled.attemptCount,2);
      assert.equal(pulled.outcomes[0].decision,'newer');
      assert.deepEqual((await command(pullPath,pullBody,202)).outcomes,pulled.outcomes);
      const rawOverview=(await request(admin+'/providers/overview',200,{session:creator})).value;
      assert.equal(rawOverview.mappings.find(row=>row.serviceId===pullParking.id).observations[0].status,'fresh');
      const pendingBody={...pullBody,runId:randomUUID()};
      const pendingPull=await command(pullPath,pendingBody,202);
      assert.equal(pendingPull.status,'retry');
      const newerPull=await command(pullPath,{...pullBody,runId:randomUUID(),scenario:'snapshot'},202);
      assert.equal(newerPull.status,'completed');
      assert.equal(newerPull.outcomes[0].decision,'gap');
      assert.equal(newerPull.outcomes[0].missingSequences,1);
      const retryWait=Math.max(0,Date.parse(pendingPull.availableAt)-Date.now());
      if(retryWait>0) await new Promise(resolve=>setTimeout(resolve,retryWait+100));
      const olderPull=await command(resumePull,{runId:pendingBody.runId},202);
      assert.equal(olderPull.status,'completed');
      assert.equal(olderPull.outcomes[0].decision,'out-of-order');
      const reservedOverview=(await request(admin+'/providers/overview',200,{session:creator})).value;
      assert.equal(reservedOverview.mappings.find(row=>row.serviceId===pullParking.id).observations[0].sequence,3);
      const badPull=await command(pullPath,{...pullBody,runId:randomUUID(),scenario:'malformed'},202);
      assert.equal(badPull.status,'dead-letter');assert.equal(badPull.errorCode,'REST_PULL_INVALID_RESPONSE');

      const webhookEvent={...fixtureEvent,eventId:randomUUID(),resourceId:'pull-only-floor',sequence:4,observedAt:new Date().toISOString()};
      const transportBody=(protocol,scenario,events=[webhookEvent])=>({runId:randomUUID(),mode:'events',events,transport:{protocol,scenario}});
      await request(admin+resumePull,401,{body:transportBody('webhook','valid')});
      await command(resumePull,{...transportBody('webhook','valid'),transport:{protocol:'webhook',scenario:'valid',secret:'not-accepted'}},400);
      await command(reconcile,transportBody('webhook','valid'),400);
      for(const scenario of ['tampered','stale']) {
        const invalidWebhook=await command(resumePull,transportBody('webhook',scenario),202);
        assert.equal(invalidWebhook.status,'dead-letter');assert.equal(invalidWebhook.errorCode,'WEBHOOK_FIXTURE_REJECTED');
      }
      const signed=transportBody('webhook','valid');
      const signedResult=await command(resumePull,signed,202);
      assert.equal(signedResult.status,'completed');assert.equal(signedResult.outcomes[0].decision,'newer');
      const replayedWebhook=await command(resumePull,{...signed,runId:randomUUID()},202);
      assert.equal(replayedWebhook.outcomes[0].decision,'duplicate');
      assert.deepEqual((await command(resumePull,signed,202)).outcomes,signedResult.outcomes);
      const amqpEvent={...webhookEvent,eventId:randomUUID(),sequence:5};
      const delivery=transportBody('rabbitmq','retry-once',[amqpEvent]);
      const firstDelivery=await command(resumePull,delivery,202);
      assert.equal(firstDelivery.status,'retry');
      const beforeDelivery=(await request(admin+'/providers/overview',200,{session:creator})).value;
      assert.equal(beforeDelivery.mappings.find(row=>row.serviceId===pullParking.id).observations[0].sequence,4);
      const deliveryWait=Math.max(0,Date.parse(firstDelivery.availableAt)-Date.now());
      if(deliveryWait>0)await new Promise(resolve=>setTimeout(resolve,deliveryWait+100));
      const redelivered=await command(resumePull,{runId:delivery.runId},202);
      assert.equal(redelivered.status,'completed');assert.equal(redelivered.attemptCount,2);
      assert.equal(redelivered.outcomes[0].decision,'newer');
      const malformedDelivery=await command(resumePull,transportBody('rabbitmq','malformed',[{...amqpEvent,eventId:randomUUID(),sequence:6}]),202);
      assert.equal(malformedDelivery.status,'dead-letter');assert.equal(malformedDelivery.errorCode,'AMQP_FIXTURE_INVALID_EVENT');
      const afterDelivery=(await request(admin+'/providers/overview',200,{session:creator})).value;
      assert.equal(afterDelivery.mappings.find(row=>row.serviceId===pullParking.id).observations[0].sequence,5);

      const templateData={label:'Mẫu phòng chờ giả lập',capacityUnit:'khách',value:{kind:'lounge',names:{vi:'Phòng chờ từ mẫu'},
        active:false,channels:['web'],placeIds:[],resources:[{key:'lounge',kind:'property',label:'Phòng chờ'}],actions:[]}};
      await request(admin+'/service-templates',401,{body:templateData});
      const template=await command('/service-templates',templateData,201);
      await command(`/service-templates/${template.id}/use`,{expectedRevision:template.revision+1},409);
      await page.getByLabel('Quản lý nội dung và phát hành').getByRole('button',{name:'Dịch vụ',exact:true}).click();
      await page.getByText('Mẫu dịch vụ dùng lại',{exact:true}).click();
      await page.getByRole('combobox',{name:'Mẫu đã lưu'}).selectOption(template.id);
      await page.getByRole('button',{name:'Dùng mẫu tạo dịch vụ mới',exact:true}).click();
      assert.equal(await page.getByRole('textbox',{name:'Tên dịch vụ · Tiếng Việt'}).inputValue(),'Phòng chờ từ mẫu');
      assert.equal(await page.getByRole('checkbox',{name:'Cho phép hiển thị sau phát hành'}).isChecked(),false);
      const serviceDrafts=(await request(admin+'/entities/service',200,{session:creator})).value.items;
      assert.ok(!serviceDrafts.some(row=>row.value.names.vi==='Phòng chờ từ mẫu'));
      await command(`/service-templates/${template.id}/archive`,{expectedRevision:template.revision});
      await request(`${admin}/service-templates/${template.id}`,404,{session:creator});
      [hotelLobby]=(await pool.request().query(`SELECT TOP(1) g.PlaceId,g.FloorId,f.LegacyFloorKey
        FROM dbo.GeometryBindingVersions g JOIN dbo.FloorRegistry f ON f.FloorId=g.FloorId
        JOIN dbo.MapSources a ON a.SourceArtifactId=g.SourceArtifactId AND a.SourceKey=N'legacy-import:v1' AND a.IsPublished=1
        JOIN dbo.PlaceRegistry p ON p.PlaceId=g.PlaceId AND p.Lifecycle=N'published'
        WHERE g.IsCurrent=1 AND g.ReleaseState=N'published' AND g.SourceMappedinID IS NOT NULL
          AND (SELECT COUNT(*) FROM dbo.AreaList x WHERE x.MappedinID=g.SourceMappedinID)=1 ORDER BY g.PlaceId;`)).recordset;
      assert.ok(hotelLobby);
      const hotelValue={kind:'hotel',names:{vi:'Khách sạn theo ngày'},placeIds:[hotelLobby.PlaceId.toLowerCase()],
        hotel:{lobbyPlaceId:hotelLobby.PlaceId.toLowerCase(),amenities:['Wi-Fi thử nghiệm','Lối vào tiếp cận']},
        resources:[{key:'room',kind:'room-type',label:'Phòng đôi',externalRef:{providerKey:'pms-fixture',code:'private-pms-room'}}],
        actions:[],channels:['web'],active:true};
      await command('/entities/service',{expectedRevision:0,value:{...hotelValue,placeIds:[]}},400);
      hotel=await command('/entities/service',{expectedRevision:0,value:hotelValue});
      await page.reload();
      await page.getByText(hotelValue.names.vi,{exact:true}).locator('..').getByRole('button',{name:'Chỉnh sửa',exact:true}).click();
      assert.equal(await page.getByLabel('Sảnh để chỉ đường').inputValue(),hotelValue.hotel.lobbyPlaceId);
      await page.getByLabel('Tiện nghi, mỗi dòng một mục').fill('Wi-Fi thử nghiệm\nLối vào tiếp cận\nQuầy lễ tân');
      const hotelSaved=page.waitForResponse(response=>response.url()===`${origin}${admin}/entities/service`&&response.request().method()==='POST');
      await page.getByRole('button',{name:'Lưu bản nháp',exact:true}).click();
      assert.equal((await hotelSaved).status(),200);
      await page.getByText(hotelValue.names.vi,{exact:true}).waitFor();
      await command('/providers',{expectedRevision:0,value:{key:'pms-fixture',name:'PMS giả lập',transport:'fixture',secretRef:null,active:true}});
      await command('/availability/events',{providerId:'pms-fixture',eventId:randomUUID(),serviceId:hotel.id,resourceKey:'room',
        sequence:1,observedAt:new Date(Date.now()-960000).toISOString(),kind:'hotel',data:{checkIn:'2027-01-05',checkOut:'2027-01-06',
          availableRooms:2}},202);
      await command('/availability/events',{providerId:'pms-fixture',eventId:randomUUID(),serviceId:hotel.id,resourceKey:'room',
        sequence:1,observedAt:new Date().toISOString(),kind:'hotel',data:{checkIn:'2027-01-07',checkOut:'2027-01-08',
          availableRooms:3,rateMinor:800000,currency:'VND',rateBasis:'night',taxes:'included',
          rateExpiresAt:new Date(Date.now()+300000).toISOString(),cancellation:{policy:'non-refundable'}}},202);
      const hotelOverview=(await request(admin+'/providers/overview',200,{session:creator})).value;
      assert.equal(hotelOverview.profiles.find(row=>row.value.key==='pms-fixture').health,'fresh');
      const hotelObservations=hotelOverview.mappings.find(row=>row.serviceId===hotel.id).observations;
      assert.equal(hotelObservations.find(row=>row.period==='2027-01-05/2027-01-06').status,'stale');
      assert.equal(hotelObservations.find(row=>row.period==='2027-01-07/2027-01-08').status,'fresh');
    }
  }
  await page.getByLabel('Quản lý nội dung và phát hành').getByRole('button',{name:'Phát hành',exact:true}).click();
  await page.getByRole('textbox',{name:'Tên bản phát hành'}).fill('Bản web');
  const preparing=page.waitForResponse(response=>response.url()===`${origin}${admin}/releases`&&response.request().method()==='POST');
  await page.getByRole('button',{name:'Tạo bản chờ duyệt'}).click();
  const prepared=await preparing;
  assert.equal(prepared.status(),200,`Portal could not prepare a release: ${prepared.ok()?'':await prepared.text()}`);
  await page.getByRole('cell',{name:'Bản web'}).waitFor();
  const releases=async target=>(await request(`${admin}/releases?channel=${target}`,200,{session:creator})).value;
  const action=(release,operation,session=creator,body={})=>command(`/releases/${release.id}/${operation}`,{digest:release.digest,...body},200,session);
  const web=(await releases('web')).releases[0];
  assert.equal((await command(`/releases/${web.id}/approve`,{digest:web.digest},403)).code,'REVIEWER_REQUIRED');
  assert.equal((await command(`/releases/${web.id}/approve`,{digest:'0'.repeat(64)},409,reviewer)).code,'HASH_CHANGED');
  await action(web,'approve',reviewer);
  await action(web,'publish');
  const kiosk=await command('/releases',{channel:'kiosk',label:'Bản kiosk',expectedRevision:0});
  await action(kiosk,'approve',reviewer);await action(kiosk,'publish');
  const mobile=await command('/releases',{channel:'mobile',label:'Bản API mobile',expectedRevision:0});
  await action(mobile,'approve',reviewer);await action(mobile,'publish');
  const active=await anonymous('web',`/places/${shop.id}`);
  assert.equal(active.releaseId,web.id);assert.equal(active.place.gallery.length,3);
  assert.deepEqual(active.place.gallery.map(item=>item.assetId),gallery.map(item=>item.assetId));
  assert.equal(active.place.gallery.find(item=>item.cover).assetId,gallery[1].assetId);
  assert.equal(active.place.description,'Mô tả cập nhật từ Portal');assert.equal(active.place.brand,'Thương hiệu V3');
  assert.equal(active.place.extras.find(x=>x.key==='counter').value,4);
  assert.equal(active.place.openingStatus.state,'open');assert.equal(active.place.canNavigate,false);
  assert.equal(active.place.badges[0].name,'Ưu đãi V3');assert.ok(!JSON.stringify(active).includes('private-fixture'));
  assert.equal((await anonymous('kiosk',`/places/${shop.id}`)).place.badges.length,0);
  assert.equal((await anonymous('mobile',`/places/${shop.id}?locale=en`)).place.name,'Fixture shop');
  if(withServices) {
    assert.equal((await anonymous('web','/bootstrap')).capabilities.services,true);
    const parkingPayload=await anonymous('web',`/services/${parking.id}`);
    assert.equal(parkingPayload.service.resources[0].capacity,120);
    assert.equal(parkingPayload.service.availability.status,'unknown');
    assert.equal(parkingPayload.service.actions[0].url,'https://example.test/booking');
    assert.ok(!JSON.stringify(parkingPayload).includes('provider-private-p1'));
    assert.equal((await anonymous('kiosk','/services')).items.length,0);
    await anonymous('kiosk',`/services/${parking.id}`,404);
    if(extensions) {
      const live=await anonymous('web',`/services/${parking.id}/availability`);
      assert.equal(live.total.data.available,50);assert.equal(live.readings[0].status,'fresh');
      assert.equal(live.groups.find(row=>row.resourceKey==='p1').data.available,50);
      assert.ok(!JSON.stringify(live).includes('parking-sandbox'));
      const lodging=(await anonymous('web',`/services/${hotel.id}`)).service;
      assert.deepEqual(lodging.hotel.amenities,['Wi-Fi thử nghiệm','Lối vào tiếp cận','Quầy lễ tân']);
      assert.equal(lodging.hotel.lobby.id,hotelLobby.PlaceId.toLowerCase());
      assert.equal(lodging.hotel.lobby.canNavigate,true);
      const rooms=await anonymous('web',`/services/${hotel.id}/availability?checkIn=2027-01-07&checkOut=2027-01-08`);
      assert.equal(rooms.readings[0].data.availableRooms,3);
      assert.equal(rooms.readings[0].data.taxes,'included');
      assert.equal(rooms.readings[0].data.cancellation.policy,'non-refundable');
      assert.equal((await anonymous('web',`/services/${hotel.id}/availability?checkIn=2027-01-08&checkOut=2027-01-09`)).readings.length,0);
      await anonymous('web',`/services/${hotel.id}/availability?checkIn=2027-02-30&checkOut=2027-03-05`,400);
      const bookingBody={serviceId:parking.id,actionKey:'booking',idempotencyKey:randomUUID(),releaseId:web.id};
      const bookingHeaders={'X-Booking-Session':'a'.repeat(64)};
      await anonymous('web','/bookings',401,{body:bookingBody});
      const booking=await anonymous('web','/bookings',200,{body:bookingBody,headers:bookingHeaders});
      assert.equal(booking.url,'https://example.test/booking');assert.equal(booking.intent.status,'pending');
      assert.equal((await anonymous('web','/bookings',200,{body:bookingBody,headers:bookingHeaders})).intent.id,booking.intent.id);
      await anonymous('web',`/bookings/${booking.intent.id}`,404,{headers:{'X-Booking-Session':'b'.repeat(64)}});
      await anonymous('kiosk',`/bookings/${booking.intent.id}`,404,{headers:bookingHeaders});
      assert.equal((await anonymous('web',`/bookings/${booking.intent.id}`,200,{headers:bookingHeaders})).intent.status,'pending');
      assert.equal((await anonymous('web',`/bookings/${booking.intent.id}/cancel`,200,{body:{},headers:bookingHeaders})).intent.status,'cancelled');
      assert.equal((await anonymous('web','/bookings',200,{body:bookingBody,headers:bookingHeaders})).url,null);

      const mock=(await anonymous('web','/bookings',200,{body:{...bookingBody,idempotencyKey:randomUUID()},headers:bookingHeaders})).intent;
      const mockPath=`/bookings/web/${mock.id}/fixture-outcome`;
      const timeout={eventId:randomUUID(),scenario:'timeout',observedAt:Date.now()};
      await request(admin+mockPath,401,{body:timeout});
      assert.equal((await command(mockPath,timeout)).intent.status,'pending');
      assert.equal((await command(mockPath,timeout)).duplicate,true);
      const late={eventId:randomUUID(),scenario:'confirmed',observedAt:Date.now()};
      assert.equal((await command(mockPath,late)).intent.status,'confirmed');
      assert.equal((await anonymous('web',`/bookings/${mock.id}`,200,{headers:bookingHeaders})).intent.status,'confirmed');
      const history=(await request(`${admin}/bookings/web/${mock.id}/events`,200,{session:creator})).value;
      assert.deepEqual(history.items.map(item=>item.scenario).sort(),['confirmed','timeout']);
      const adminBookings=(await request(`${admin}/bookings/web`,200,{session:creator})).value;
      assert.ok(adminBookings.items.some(item=>item.id===mock.id&&item.status==='confirmed'));
      assert.ok(!JSON.stringify(adminBookings).includes('subjectId'));
    }
  }
  if(extensions) {
    const mappedPlace=(await anonymous('web',`/places/${hotelLobby.PlaceId.toLowerCase()}`)).place;
    assert.equal(mappedPlace.floorId,hotelLobby.FloorId.toLowerCase());
    assert.equal(mappedPlace.mapFloorId,hotelLobby.LegacyFloorKey.trim());
    assert.equal(mappedPlace.locationRef?.mappedinFloorId,hotelLobby.LegacyFloorKey.trim());
    const metric={id:randomUUID(),releaseId:web.id,kind:'search',consent:true};
    await anonymous('web','/metrics',400,{body:{...metric,consent:false}});
    await anonymous('web','/metrics',400,{body:{...metric,query:'private query'}});
    assert.equal((await anonymous('web','/metrics',202,{body:metric})).accepted,true);
    assert.equal((await anonymous('web','/metrics',202,{body:metric})).accepted,false);
    assert.equal((await anonymous('web','/metrics',202,{body:{...metric,id:randomUUID()},headers:{'User-Agent':'Googlebot'}})).accepted,false);
    await anonymous('web','/metrics',400,{body:{...metric,id:randomUUID(),entityId:shop.id}});
    await anonymous('web','/metrics',404,{body:{...metric,id:randomUUID(),kind:'place-open',entityId:randomUUID()}});
    await anonymous('web','/metrics',202,{body:{...metric,id:randomUUID(),kind:'place-open',entityId:shop.id}});
    await request(admin+'/metrics',401);
    const summary=(await request(admin+'/metrics',200,{session:creator})).value.items;
    assert.equal(summary.find(row=>row.channel==='web'&&row.kind==='search').total,1);
    const detail=(await request(admin+'/metrics?days=7&channel=web&dimension=entity',200,{session:creator})).value;
    assert.equal(detail.days,7);
    assert.ok(detail.items.some(row=>row.kind==='place-open'&&row.entityId===shop.id&&row.releaseId===web.id&&row.total===1));
    await request(admin+'/metrics?days=31',400,{session:creator});
    const csv=await request(admin+'/metrics?format=csv',200,{session:creator,binary:true});
    assert.match(csv.value.toString(),/web,search,1/);
    await request(admin+'/metrics?format=csv',401);
    // Verify the exact Vietnam-calendar retention boundary and site isolation in STG.
    const otherSite=`fixture-${randomBytes(8).toString('hex')}`;
    const expired= randomUUID(), retained=randomUUID(), unrelated=randomUUID();
    try {
      await pool.request().input('site',sql.NVarChar(50),site).input('otherSite',sql.NVarChar(50),otherSite)
        .input('expired',sql.UniqueIdentifier,expired).input('retained',sql.UniqueIdentifier,retained)
        .input('unrelated',sql.UniqueIdentifier,unrelated).query(`
        IF DB_NAME()<>N'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL' OR DB_ID()=DB_ID(N'MappedIn3DModels') THROW 52300,'Invalid fixture DB',1;
        DECLARE @today date=CONVERT(date,DATEADD(hour,7,SYSUTCDATETIME()));
        INSERT dbo.UsageMetrics(SiteId,EventId,BucketDate,ChannelId,EventType) VALUES
          (@site,@expired,DATEADD(day,-30,@today),'kiosk','search'),
          (@site,@retained,DATEADD(day,-29,@today),'kiosk','search'),
          (@otherSite,@unrelated,DATEADD(day,-30,@today),'kiosk','search');`);
      const metricStore=await openPersistentAssetStore(directory);
      await createPortalV3Repository({pool,sql,site,assetObjectStore:metricStore}).pruneMetrics();
      const {recordset}=await pool.request().input('site',sql.NVarChar(50),site).input('otherSite',sql.NVarChar(50),otherSite)
        .input('expired',sql.UniqueIdentifier,expired).input('retained',sql.UniqueIdentifier,retained)
        .input('unrelated',sql.UniqueIdentifier,unrelated).query(`
        SELECT LOWER(CONVERT(char(36),EventId)) AS id FROM dbo.UsageMetrics
        WHERE (SiteId=@site AND EventId IN (@expired,@retained)) OR (SiteId=@otherSite AND EventId=@unrelated);`);
      assert.deepEqual(recordset.map(row=>row.id).sort(),[retained,unrelated].sort());
      const window=(await request(admin+'/metrics?days=30&channel=kiosk',200,{session:creator})).value;
      assert.ok(window.items.some(row=>row.channel==='kiosk'&&row.kind==='search'&&row.total===1));
    } finally {
      await pool.request().input('otherSite',sql.NVarChar(50),otherSite).input('unrelated',sql.UniqueIdentifier,unrelated).query(`
        IF DB_NAME()<>N'MappedIn3DModels_PORTAL_SCHEMA_REHEARSAL' OR DB_ID()=DB_ID(N'MappedIn3DModels') THROW 52300,'Invalid fixture DB',1;
        DELETE FROM dbo.UsageMetrics WHERE SiteId=@otherSite AND EventId=@unrelated;`);
      const {recordset:[row]}=await pool.request().input('otherSite',sql.NVarChar(50),otherSite)
        .input('unrelated',sql.UniqueIdentifier,unrelated).query(`SELECT COUNT(*) AS remaining FROM dbo.UsageMetrics WHERE SiteId=@otherSite AND EventId=@unrelated;`);
      assert.equal(row.remaining,0);
    }
  }
  assert.equal((await request(active.place.gallery[0].url,200,{binary:true})).response.headers.get('content-type'),'image/png');
  const retention=(await request('/api/admin/staging-publications/asset-retention-preview',200,{session:creator})).value;
  assert.equal(retention.coverage.v3ReleaseAssets,'bounded-complete');
  assert.ok(retention.v3Releases.some(release=>release.releaseId===web.id&&release.images.length===3));
  await anonymous('web',`/media/${hiddenPhoto.assetId}/1`,404);
  const alias=await anonymous('web',`/place-links/resolve?${new URLSearchParams({legacy:duplicates.MappedinID.trim()})}`);
  assert.equal(alias.state,'ambiguous');assert.ok(alias.candidates.every(place=>place.canNavigate===false));
  for(const q of ['A1','Cửa ra A1','Cửa vào A1','cua vao sanh A1']) {
    assert.ok((await anonymous('web',`/search?${new URLSearchParams({q,limit:'100'})}`)).items.some(x=>x.id===first.id),q);
  }
  assert.ok((await anonymous('web','/search?q=gift%20coffee&openNow=true')).items.some(x=>x.id===shop.id));

  async function sampleApi(path) {
    const warmBody=await anonymous('web',path);
    const samples=[];
    for(let index=0;index<12;index++) {
      const begin=performance.now();
      await anonymous('web',path);
      samples.push(performance.now()-begin);
    }
    samples.sort((left,right)=>left-right);
    return {requests:samples.length,medianMs:Math.round(samples[5]),p95Ms:Math.round(samples[Math.ceil(samples.length*0.95)-1]),
      payloadBytes:Buffer.byteLength(JSON.stringify(warmBody))};
  }
  const performanceBaseline={detail:await sampleApi(`/places/${shop.id}`),search:await sampleApi('/search?q=gift%20coffee')};

  for(const target of ['web','kiosk']) {
    const guest=await browser.newContext({viewport:target==='kiosk'?{width:768,height:1024}:{width:1400,height:850}});
    await guest.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    const visitor=await guest.newPage();
    await visitor.goto(`${viewer(target)}&place=${shop.id}`);
    await visitor.getByText('Mô tả cập nhật từ Portal',{exact:true}).waitFor({timeout:15000});
    if(withServices&&target==='web') {
      await visitor.getByRole('heading',{name:parkingName,exact:true}).waitFor();
      await visitor.getByRole('button',{name:'Đặt chỗ tại đối tác',exact:true}).click();
      assert.equal(await visitor.getByRole('link',{name:'Tiếp tục đến website đối tác'}).getAttribute('href'),'https://example.test/booking');
      if(extensions) {
        await visitor.getByText('Wi-Fi thử nghiệm',{exact:true}).waitFor();
        const destination=await visitor.getByRole('link',{name:'Chỉ đường đến sảnh',exact:true}).getAttribute('href');
        assert.equal(new URL(destination,origin).searchParams.get('portalDestination'),hotelLobby.PlaceId.toLowerCase());
        await request(destination,401);
        await request(destination,200,{session:creator});
        await visitor.getByRole('button',{name:'Xem chỗ còn trống'}).click();
        await visitor.getByText(/Còn 50 trên 120 chỗ/).first().waitFor();
        if(await visitor.getByLabel('Chia sẻ lượt tương tác ẩn danh').isChecked()) throw Error('Metrics must default to opt-out');
        const impression=visitor.waitForResponse(response=>response.url()===`${origin}${scope('web')}/metrics`
          &&response.request().postDataJSON()?.kind==='campaign-impression',{timeout:12000});
        await visitor.getByLabel('Chia sẻ lượt tương tác ẩn danh').check();
        await visitor.locator(`[data-campaign-id="${campaign.id}"]`).first().scrollIntoViewIfNeeded();
        assert.equal((await impression).status(),202);
        await visitor.locator('#viewer-query').fill('Quầy nhập hàng loạt');
        const event=visitor.waitForResponse(response=>response.url()===`${origin}${scope('web')}/metrics`
          &&response.request().method()==='POST'&&response.request().postDataJSON()?.kind==='search',{timeout:12000});
        await visitor.getByRole('button',{name:'Tìm kiếm',exact:true}).click();
        const metricsResponse=await event;
        assert.equal(metricsResponse.status(),202);
        const summary=(await request(admin+'/metrics',200,{session:creator})).value.items;
        assert.equal(summary.find(row=>row.channel==='web'&&row.kind==='search').total,2);
        assert.equal(summary.find(row=>row.channel==='web'&&row.kind==='campaign-impression').total,1);
        console.log('Portal V3 fixture: viewer consent and metric verified');
      }
    }
    assert.equal((await guest.cookies(origin)).some(cookie=>cookie.name==='admin_access_token'),false);
    await guest.close();
    console.log(`Portal V3 fixture: ${target} viewer verified`);
  }

  const page1=await anonymous('web','/places?limit=1');
  await command(`/campaigns/${campaign.id}/suppression`,{suppressed:true});
  assert.equal((await anonymous('web','/campaigns')).items.length,0);
  await anonymous('web',`/places?${new URLSearchParams({limit:'1',cursor:page1.nextCursor})}`,409);
  await command(`/campaigns/${campaign.id}/suppression`,{suppressed:false});
  await command('/entities/place',{id:shop.id,expectedRevision:3,value:{names:{vi:'Đổi tên chưa phát hành'},gallery:[gallery[0]]}});
  assert.equal((await anonymous('web',`/places/${shop.id}`)).place.name,testTitle);
  const changed=await command('/releases',{channel:'web',label:'Bản web mới',expectedRevision:1});
  await action(changed,'approve',reviewer);await action(changed,'publish');
  const next=(await anonymous('web',`/places/${shop.id}`)).place;
  assert.equal(next.name,'Đổi tên chưa phát hành');assert.equal(next.gallery.length,1);
  assert.equal((await anonymous('kiosk',`/places/${shop.id}`)).releaseId,kiosk.id);
  await anonymous('web',`/places/${shop.id}`,409,{headers:{'X-Portal-Release':web.id}});
  const rollback=await command('/releases',{channel:'web',label:'Khôi phục bản web',expectedRevision:2,restoreId:web.id});
  await action(rollback,'approve',reviewer);
  const scheduleAt=new Date(Date.now()+1500).toISOString();
  await action(rollback,'schedule',creator,{runAt:scheduleAt});
  await new Promise(resolve=>setTimeout(resolve,1600));
  const store=await openPersistentAssetStore(directory);
  assert.equal(await createPortalV3Repository({pool,sql,site,assetObjectStore:store}).runDue(),1);
  assert.equal((await anonymous('web',`/places/${shop.id}`)).place.name,testTitle);
  assert.equal((await anonymous('web',`/places/${shop.id}`)).place.gallery.length,3);
  assert.equal(child.pid,initialPid);assert.equal(child.exitCode,null);
  assert.equal(await buildHash(),initialBuildHash);
  assert.deepEqual(await protectedFingerprint(pool),initialFingerprint);
  evidence={status:'PASS',database:health.database,identity:true,legacyWriteGuard:true,adminBrowserEdit:true,anonymousWebKiosk:true,
    mobileContract:true,assetDraftIsolation:true,v3AssetRetention:true,openingHours:true,partnerPrivacy:true,campaignScope:true,search:true,
    scheduledRollback:true,sourceAndStagingFingerprintsUnchanged:true,buildAndProcessUnchanged:true,buildSha256:initialBuildHash,performanceBaseline,
    ...(withServices?{serviceCatalog:true,standaloneParking:true,externalBookingLink:true}: {}),
    ...(extensions?{csvImport:true,staleImportGuard:true,providerEventIsolation:true,parkingAvailability:true,hotelDateQuery:true,hotelLobbyAndAmenities:true,
      providerMapping:true,providerDurableReconcile:true,providerLoopbackRestPull:true,providerWebhookFixture:true,providerRabbitMqFixture:true,bookingIntent:true,bookingFixtureOutcome:true,
      unifiedNavigation:true,parkingHierarchy:true,
      partnerScopeAndRevocation:true,partnerIndependentReview:true,partnerProposalSchedule:true,membershipConsentDeletion:true,simulatedNotificationDelivery:true,
      consentedMetrics:true,metricsDedup:true,metricsDimensions:true,metricsRetention:true,metricsAccess:true,viewerCampaignImpressions:true,viewerMetricsConsent:true,
      internalHoursProposals:true,stableAndSdkFloorIds:true,
      servicePresetUi:true,savedServiceTemplate:true,authenticatedMapAndKioskEntries:true}: {})};
} finally {
  try {
    await browser?.close();
    if(child?.connected) {const exit=once(child,'exit',{signal:AbortSignal.timeout(20000)});child.disconnect();await exit;}
  } finally {
    try {
      await cleanup();
      const [{remaining}]=(await pool.request().input('site',sql.NVarChar(50),site).query(`SELECT SUM(n) AS remaining FROM (
        SELECT COUNT(*) AS n FROM dbo.ContentDrafts WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.ContentReleases WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.AuditLogs WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.UsageMetrics WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.ServiceAvailability WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.AvailabilityEvents WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.ContentProposals WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.Providers WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.ProviderSyncJobs WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.ProviderEventReceipts WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.ProviderSyncRuns WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.BookingRequests WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.BookingEvents WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.PartnerAccess WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.PartnerProposals WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.EngagementTestSubjects WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.ServiceTemplates WHERE SiteId=@site UNION ALL
        SELECT COUNT(*) FROM dbo.AdminUsers WHERE Username LIKE @site+N'-%') counts`)).recordset;
      assert.equal(remaining,0,'Staging fixture rows must be cleaned up');
      if(initialFingerprint) assert.deepEqual(await protectedFingerprint(pool),initialFingerprint);
    } finally {
      await pool.close();
      const root=relative(tmpdir(),directory);
      assert.ok(/^portal-v3-staging-[^/\\]+$/.test(root)&&!isAbsolute(root));
      await rm(directory,{recursive:true,force:true});
    }
  }
}
console.log(JSON.stringify({...evidence,fixturesRemoved:true}));
