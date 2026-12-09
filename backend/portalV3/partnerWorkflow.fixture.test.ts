import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import sql from 'mssql';
import {createPartnerRepository} from './partnerRepository';
import {registerPartnerRoutes} from './partnerRoutes';
import {tokenDigest} from './partnerPolicy';

const placeA='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',placeB='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const partnerA='11111111-1111-4111-8111-111111111111',partnerB='22222222-2222-4222-8222-222222222222';
const assetA='33333333-3333-4333-8333-333333333333',assetB='44444444-4444-4444-8444-444444444444';
const site='fixture-ff10000000000000',at=new Date('2026-11-26T00:00:00Z');
const issuer={id:1,username:'issuer'},reviewer={id:2,username:'reviewer'},publisher={id:3,username:'publisher'};

function fixture() {
    let enabled=true,failProposalWrite=false,db='MappedIn3DModels_STG';
    const staff=new Set([issuer.id,reviewer.id,publisher.id]);
    const state={access:new Map<string,any>(),proposals:new Map<string,any>(),audits:[] as any[],drafts:new Map<string,any>(),
        sources:new Map([[placeA,{PlaceId:placeA,Lifecycle:'published',AreaListID:1,VN:'Fixture A',InformationVI:'Original',OpeningHours:'08:00–18:00'}]])};
    const draft=(kind:string,id:string,value:unknown,revision=1)=>state.drafts.set(`${kind}:${id}`,{Revision:revision,ContentJson:JSON.stringify(value)});
    draft('partner',partnerA,{name:'A',brand:'A',active:true,placeIds:[placeA]});
    draft('partner',partnerB,{name:'B',brand:'B',active:true,placeIds:[placeB]});
    draft('place',placeB,{names:{vi:'Fixture B'}});
    const holds:string[]=[];
    function query(statement:string,p:Record<string,any>) {
        const rows=(...recordset:any[])=>({recordset,rowsAffected:[recordset.length]});
        const write=(count=1)=>({recordset:[],rowsAffected:[count]});
        if(statement.includes('DB_NAME()'))return rows({db,id:12,sourceId:10});
        if(statement.includes('sp_getapplock')) {
            holds.push(statement.includes("N'Exclusive'")?'write':'read');
            return rows({lockStatus:0});
        }
        if(statement.includes('FROM dbo.AdminUsers'))return rows(...(staff.has(p.staff)?[{Id:p.staff}]:[]));
        if(statement.includes('FROM dbo.PlaceRegistry'))return rows(...[state.sources.get(p.id)].filter(Boolean));
        if(statement.includes('FROM dbo.MapReleaseChannels'))return rows();
        if(statement.includes('FROM dbo.ImageReviews')) {
            return [assetA,assetB].includes(p.asset)&&(p.revision===undefined||p.revision===1)?rows({Decision:'approve'}):rows();
        }
        assert.equal(p.site,site);
        if(statement.startsWith('SELECT')&&statement.includes('dbo.ContentDrafts'))return rows(...[state.drafts.get(`${p.kind}:${p.id}`)].filter(Boolean));
        if(statement.startsWith('INSERT dbo.ContentDrafts')) {draft(p.kind,p.id,JSON.parse(p.json),p.next);return write();}
        if(statement.startsWith('UPDATE dbo.ContentDrafts')) {
            if(state.drafts.get(`${p.kind}:${p.id}`)?.Revision!==p.expected)return write(0);
            draft(p.kind,p.id,JSON.parse(p.json),p.next);return write();
        }
        if(statement.startsWith('SELECT')&&statement.includes('dbo.PartnerAccess')) {
            const access=[...state.access.values()];
            return rows(...access.filter(a=>(!p.id||a.PrincipalId===p.id)&&(!p.hash||a.TokenHash===p.hash)&&(!p.partner||a.PartnerId===p.partner)));
        }
        if(statement.startsWith('INSERT dbo.PartnerAccess')) {
            state.access.set(p.id,{PrincipalId:p.id,PartnerId:p.partner,TokenHash:p.hash,ExpiresAt:p.expiry,PlacesJson:p.places,
                AssetsJson:p.assets,IssuedByStaffId:p.issuer,Status:'active',Revision:1});
            return write();
        }
        if(statement.startsWith('UPDATE dbo.PartnerAccess')) {
            const access=state.access.get(p.id);
            if(access?.Revision!==p.expected||access.Status!=='active')return write(0);
            Object.assign(access,{Status:'revoked',Revision:access.Revision+1});return write();
        }
        if(statement.startsWith('SELECT')&&statement.includes('dbo.PartnerProposals')) {
            const proposals=[...state.proposals.values()];
            if(statement.includes('ProposalId=@id')) return rows(...proposals.filter(a=>a.ProposalId===p.id&&(!p.principal||a.PrincipalId===p.principal)));
            return rows(...proposals.filter(a=>(!p.id||a.PrincipalId===p.id)&&(!p.partner||a.PartnerId===p.partner)));
        }
        if(/^(?:INSERT|UPDATE) dbo\.PartnerProposals/.test(statement)) {
            if(failProposalWrite&&statement.startsWith('UPDATE')) {failProposalWrite=false;return write(0);}
            const previous=state.proposals.get(p.id);
            if(p.expected!==undefined&&previous?.Revision!==p.expected)return write(0);
            state.proposals.set(p.id,{ProposalId:p.id,PrincipalId:p.principal,PartnerId:p.partner,PlaceId:p.place,SourceHash:p.hash,
                Revision:p.revision,StateJson:p.state,PayloadJson:p.payload,BaseJson:p.base,ReviewNote:p.note});
            return write();
        }
        if(statement.startsWith('INSERT dbo.AuditLogs')) {state.audits.push({...p});return write();}
        throw new Error('Unexpected fixture SQL: '+statement);
    }
    const pool={transaction() {
        const snapshot=structuredClone(state);
        return {begin:async(level:unknown)=>assert.equal(level,sql.ISOLATION_LEVEL.SERIALIZABLE),commit:async()=>{},
            rollback:async()=>Object.assign(state,snapshot),request() {
                const inputs:Record<string,unknown>={};
                return {input(name:string,_type:unknown,value:unknown) {inputs[name]=value;return this;},
                    async query(statement:string) {return query(statement.trim(),inputs);}};
            }};
    }};
    const repository=createPartnerRepository({pool:pool as unknown as sql.ConnectionPool,sql,site,enabled:()=>enabled});
    return {repository,state,draft,holds,staff,setEnabled(value:boolean){enabled=value;},setDatabase(value:string){db=value;},
        failProposalWrite(){failProposalWrite=true;}};
}

test('two grants isolate place, proposal and media scope, and revocation is durable',async()=>{
    const {repository:r,state,holds,draft}=fixture();
    const a=await r.issueAccess(issuer,partnerA,[placeA],[assetA],at);
    const b=await r.issueAccess(issuer,partnerB,[placeB],[assetB],at);
    assert.equal(state.access.get(a.id).TokenHash,tokenDigest(a.token));
    assert.ok(!JSON.stringify(await r.listAccess(issuer)).includes(a.token));
    assert.ok(state.audits.every(row=>!JSON.stringify(row).includes(a.token)));
    const view=await r.overview(a.token,at),[place]=view.places;
    assert.deepEqual(view.places.map(row=>row.id),[placeA]);
    assert.deepEqual(view.assetIds,[assetA]);
    await assert.rejects(r.submit(a.token,placeB,'description',{vi:'Other'},place.revision,place.baseVersion,at),{code:'FORBIDDEN'});
    await assert.rejects(r.submit(a.token,placeA,'gallery',[{assetId:assetB,revision:1}],place.revision,place.baseVersion,at),{code:'FORBIDDEN'});
    const item=await r.submit(a.token,placeA,'gallery',[{assetId:assetA,revision:1}],place.revision,place.baseVersion,at);
    assert.deepEqual((await r.overview(b.token,at)).items,[]);
    await assert.rejects(r.revise(b.token,item.proposal.id,2,[],place.revision,place.baseVersion,at),{code:'NOT_FOUND'});
    assert.equal((await r.overview(a.token,at)).items.length,1);
    await assert.rejects(r.revokeAccess(issuer,a.id,0),{code:'REVISION_CONFLICT'});
    await r.revokeAccess(issuer,a.id,1);
    await assert.rejects(r.overview(a.token,at),{code:'FORBIDDEN'});
    await assert.rejects(r.review(reviewer,item.proposal.id,'approve',2,at),{code:'FORBIDDEN'});
    assert.equal((await r.listAccess(issuer)).find(row=>row.id===a.id).status,'revoked');
    await assert.rejects(r.overview(b.token,new Date(b.expiresAt)),{code:'FORBIDDEN'});
    draft('partner',partnerB,{name:'B',brand:'B',active:true,placeIds:[]},2);
    assert.deepEqual((await r.overview(b.token,at)).places,[]);
    assert.ok(holds.includes('read')&&holds.includes('write'));
});

test('review compares persistent values, handles rework and source drift, and applies by transaction CAS',async()=>{
    const f=fixture(),r=f.repository;
    const a=await r.issueAccess(issuer,partnerA,[placeA],[],at);
    const [original]=(await r.overview(a.token,at)).places;
    const submit=()=>r.submit(a.token,placeA,'description',{vi:'Proposed'},original.revision,original.baseVersion,at);
    const item=await submit(),id=item.proposal.id;
    await assert.rejects(r.review(issuer,id,'approve',2,at),{code:'FORBIDDEN'});
    f.state.sources.get(placeA).InformationVI='Updated source';
    await assert.rejects(submit(),{code:'SOURCE_CHANGED'});
    await assert.rejects(r.review(reviewer,id,'approve',2,at),{code:'SOURCE_CHANGED'});
    const stale=await r.reviewDetail(reviewer,id,at);
    assert.deepEqual(stale.comparison,{base:{value:{vi:'Original'}},current:{value:{vi:'Updated source'},revision:0},baseConflict:'SOURCE_CHANGED'});
    await r.review(reviewer,id,'request-changes',2,at,'Review against the current source.');
    const partner=await r.overview(a.token,at);
    assert.equal(partner.items[0].reviewNote,'Review against the current source.');
    assert.equal(partner.items[0].canResubmit,true);
    const [place]=partner.places;
    const revision=await r.revise(a.token,id,3,{vi:'Reworked'},place.revision,place.baseVersion,at);
    await assert.rejects(r.review(reviewer,id,'approve',3,at),{code:'REVISION_CONFLICT'});
    const approved=await r.review(reviewer,id,'approve',revision.proposal.revision,at);
    f.staff.delete(reviewer.id);
    await assert.rejects(r.review(publisher,id,'apply',approved.proposal.revision,at),{code:'FORBIDDEN'});
    f.staff.add(reviewer.id);
    f.failProposalWrite();
    const count=f.state.audits.length;
    await assert.rejects(r.review(publisher,id,'apply',approved.proposal.revision,at),{code:'REVISION_CONFLICT'});
    assert.equal(f.state.drafts.has(`place:${placeA}`),false);
    assert.equal(f.state.audits.length,count);
    const applied=await r.review(publisher,id,'apply',approved.proposal.revision,at);
    assert.equal(applied.proposal.state,'applied');
    assert.deepEqual(JSON.parse(f.state.drafts.get(`place:${placeA}`).ContentJson),{descriptions:{vi:'Reworked'}});
    assert.deepEqual(f.state.audits.slice(-2).map(row=>[row.kind,row.action]),[['place','save'],['partner-proposal','apply']]);
});

test('an approved proposal cannot overwrite a newer draft and a rebase clears its approval',async()=>{
    const f=fixture(),r=f.repository;
    const grant=await r.issueAccess(issuer,partnerA,[placeA],[],at);
    const [place]=(await r.overview(grant.token,at)).places;
    const schedule={weekly:{mon:[{open:'08:00',close:'18:00'}]}};
    const submitted=await r.submit(grant.token,placeA,'opening-hours',schedule,place.revision,place.baseVersion,at);
    const id=submitted.proposal.id;
    const approved=await r.review(reviewer,id,'approve',submitted.proposal.revision,at);
    f.draft('place',placeA,{website:'https://fixture.invalid/'},1);
    await assert.rejects(r.review(publisher,id,'apply',approved.proposal.revision,at),{code:'BASE_CHANGED'});
    const comparison=(await r.reviewDetail(reviewer,id,at)).comparison;
    assert.equal(comparison.baseConflict,'BASE_CHANGED');
    const current=await r.overview(grant.token,at);
    assert.equal(current.items[0].canResubmit,true);
    const [updated]=current.places;
    const rebased=await r.revise(grant.token,id,approved.proposal.revision,schedule,updated.revision,updated.baseVersion,at);
    assert.equal(rebased.proposal.state,'submitted');
    assert.equal(rebased.proposal.reviewedBy,null);
    await assert.rejects(r.review(publisher,id,'apply',rebased.proposal.revision,at),{code:'INVALID_TRANSITION'});
    const reapproved=await r.review(reviewer,id,'approve',rebased.proposal.revision,at);
    await r.review(publisher,id,'apply',reapproved.proposal.revision,at);
    const draft=f.state.drafts.get(`place:${placeA}`);
    assert.equal(draft.Revision,2);
    assert.deepEqual(JSON.parse(draft.ContentJson),{website:'https://fixture.invalid/',schedule:{...schedule,
        exceptions:[],temporaryClosures:[],closingSoonMinutes:30}});
});

test('scheduled partner changes preserve the draft until a publisher applies them after the due time',async()=>{
    const f=fixture(),r=f.repository;
    const grant=await r.issueAccess(issuer,partnerA,[placeA],[],at);
    const [place]=(await r.overview(grant.token,at)).places;
    const submitted=await r.submit(grant.token,placeA,'description',{vi:'Scheduled'},place.revision,place.baseVersion,at);
    const id=submitted.proposal.id;
    const approved=await r.review(reviewer,id,'approve',submitted.proposal.revision,at);
    const due=at.getTime()+1000;
    const scheduled=await r.review(publisher,id,'schedule',approved.proposal.revision,at,null,due);
    assert.equal(scheduled.proposal.state,'scheduled');
    assert.equal(scheduled.proposal.publishAt,due);
    assert.equal(f.state.drafts.has(`place:${placeA}`),false);
    await assert.rejects(r.review(publisher,id,'apply',scheduled.proposal.revision,at),{code:'NOT_DUE'});
    const applied=await r.review(publisher,id,'apply',scheduled.proposal.revision,new Date(due));
    assert.equal(applied.proposal.state,'applied');
    assert.deepEqual(JSON.parse(f.state.drafts.get(`place:${placeA}`).ContentJson),{descriptions:{vi:'Scheduled'}});
});

test('a proposed future opening survives payload integrity checks and draft application',async()=>{
    const {repository:r,state}=fixture();
    const grant=await r.issueAccess(issuer,partnerA,[placeA],[],at);
    const [place]=(await r.overview(grant.token,at)).places;
    const weekly={mon:[{open:'08:00',close:'18:00'}]};
    const schedule={weekly,startsAt:'2027-01-04T08:00:15.123+07:00'};
    const submitted=await r.submit(grant.token,placeA,'opening-hours',schedule,place.revision,place.baseVersion,at);
    const id=submitted.proposal.id;
    const canonical={weekly,exceptions:[],temporaryClosures:[],closingSoonMinutes:30,startsAt:'2027-01-04T01:00:15.123Z'};
    assert.deepEqual(JSON.parse(state.proposals.get(id).PayloadJson),{kind:'opening-hours',value:canonical});
    const approved=await r.review(reviewer,id,'approve',submitted.proposal.revision,at);
    await r.review(publisher,id,'apply',approved.proposal.revision,at);
    assert.deepEqual(JSON.parse(state.drafts.get(`place:${placeA}`).ContentJson).schedule,canonical);
    assert.deepEqual((await r.overview(grant.token,at)).places[0].schedule,canonical);
});

test('loopback routes fail closed without a trial flag, same origin, bearer, or database staff session',async t=>{
    const f=fixture(),app=express();
    app.use(express.json());
    registerPartnerRoutes(app,{repository:f.repository,enabled:()=>enabled,now:()=>at,requireAdmin(req,res,next){
        const mode=req.get('x-fixture-admin');
        if(!mode)return void res.sendStatus(401);
        Object.assign(req,{admin:{role:'admin',sub:issuer.username},adminAccount:{id:issuer.id,mustChangePassword:mode==='reset'},
            adminAuthMode:mode==='legacy'?'environment':'database'});
        next();
    }});
    let enabled=false;
    const server=app.listen(0,'127.0.0.1');
    await new Promise<void>((resolve,reject)=>server.once('listening',resolve).once('error',reject));
    t.after(()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())));
    const address=server.address();
    assert.ok(address&&typeof address==='object');
    const origin='http://127.0.0.1:'+address.port;
    const api='/api/partner/v3/trial',admin='/api/admin/v3/partner-trial';
    const call=(path:string,headers:Record<string,string>={},body?:unknown)=>fetch(origin+path,{method:body===undefined?'GET':'POST',
        headers:{...headers,...(body===undefined?{}:{'Content-Type':'application/json'})},body:body===undefined?undefined:JSON.stringify(body)});
    const code=async(response:Response,status:number,value:string)=>{
        assert.equal(response.status,status);assert.equal(response.headers.get('cache-control'),'no-store');
        assert.equal((await response.json()).code,value);
    };
    await code(await call(api),503,'PARTNER_TRIAL_DISABLED');
    enabled=true;
    await code(await call(api,{Cookie:'trial=fixture'}),401,'PARTNER_AUTH_REQUIRED');
    await code(await call(admin+'/access',{'x-fixture-admin':'legacy'}),403,'DATABASE_ACCOUNT_REQUIRED');
    await code(await call(admin+'/access',{'x-fixture-admin':'reset'}),403,'DATABASE_ACCOUNT_REQUIRED');
    const grant={partnerId:partnerA,placeIds:[placeA],assetIds:[]};
    const staffHeaders={'x-fixture-admin':'database',Origin:origin};
    await code(await call(admin+'/access',{'x-fixture-admin':'database'},grant),403,'SAME_ORIGIN_REQUIRED');
    const response=await call(admin+'/access',staffHeaders,grant);
    assert.equal(response.status,201);
    const {token}=await response.json();
    const auth={Authorization:'Bearer '+token,Origin:origin};
    const overview=await call(api,auth);
    assert.equal(overview.status,200);
    const {places:[place]}=await overview.json();
    const body={placeId:place.id,kind:'description',value:{vi:'Trial'},expectedBaseRevision:place.revision};
    await code(await call(api+'/proposals',{...auth,Origin:'http://localhost.invalid'},body),403,'SAME_ORIGIN_REQUIRED');
    await code(await call(api+'/proposals',{...auth,'Sec-Fetch-Site':'cross-site'},body),403,'SAME_ORIGIN_REQUIRED');
    await code(await call(api+'/proposals',auth,body),400,'INVALID_INPUT');
    await code(await call(api+'/proposals',auth,{...body,expectedBaseVersion:place.baseVersion,role:'admin'}),400,'INVALID_INPUT');
    const startsAt='2027-01-04T08:00:15.123+07:00';
    const submitted=await call(api+'/proposals',auth,{
        ...body,kind:'opening-hours',value:{weekly:{},startsAt},expectedBaseVersion:place.baseVersion
    });
    assert.equal(submitted.status,201);
    const {proposal}=await submitted.json();
    const detail=await call(admin+'/proposals/'+proposal.id,staffHeaders);
    assert.equal(detail.status,200);
    const reviewed=await detail.json();
    assert.deepEqual(reviewed.comparison.base.value,{schedule:null,legacyHours:'08:00–18:00'});
    assert.equal(reviewed.payload.value.startsAt,'2027-01-04T01:00:15.123Z');
    assert.equal((await call(admin+'/proposals/'+proposal.id,auth)).status,401);
    f.setDatabase('MappedIn3DModels');
    await code(await call(api,auth),503,'STAGING_ONLY');
    f.setEnabled(false);
    await code(await call(api,auth),503,'WP05_DISABLED');
});
