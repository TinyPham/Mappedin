import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import test, {type TestContext} from 'node:test';
import express from 'express';
import {canAccessPortal} from '../auth/portalPermissions';
import {channels,defaultSettings,PortalError,snapshotDigest} from './model';
import {createPortalV3Repository} from './repository';
import {registerPortalV3Routes} from './routes';

type Options=Parameters<typeof createPortalV3Repository>[0];
type Params=Record<string,any>;
const assetId='00000000-0000-4000-8000-000000000021';
const campaignId='00000000-0000-4000-8000-000000000022';
const allCampaignId='00000000-0000-4000-8000-000000000023';
const serviceId='00000000-0000-4000-8000-000000000024';
const settingsId='00000000-0000-4000-8000-000000000011';
const path='/api/admin/v3/releases';
const revisions={web:0,kiosk:0,mobile:0};
const create={channel:'all',label:'Airport update',expectedRevisions:revisions};
const assetBytes=Buffer.from('fixture image');
const asset={assetId,revision:1};

function database(commercialOnKiosk=false,placeDrafts:Params[]=[]) {
    let state={releases:new Map<string,Params>(),heads:new Map<string,Params>(),pins:new Map<string,Params[]>(),audits:[] as Params[]};
    let assetApproved=true,reviewerActive=true,failPinnedAudit=false;
    const stats={commits:0,rollbacks:0};
    const sql={ISOLATION_LEVEL:{SERIALIZABLE:4},NVarChar:()=>null,VarChar:()=>null,Char:()=>null} as unknown as Options['sql'];
    const pool={transaction() {
        let working:typeof state,exclusive=false;
        return {
            async begin(level:number) {assert.equal(level,4);working=structuredClone(state);},
            async commit() {state=working;stats.commits++;},
            async rollback() {stats.rollbacks++;},
            request() {
                const p:Params={};
                return {
                    input(key:string,_type:unknown,value:unknown) {p[key]=value;return this;},
                    async query(query:string) {
                        const result=(...recordset:unknown[])=>({recordset});
                        if(query.includes('sp_getapplock')) {
                            exclusive=query.includes("@LockMode=N'Exclusive'");
                            return result({lockStatus:0});
                        }
                        if(query.includes('FROM dbo.PlaceRegistry')||query.includes('FROM dbo.MapReleaseChannels')) return result();
                        if(query.includes('FROM dbo.ContentDrafts')) return result(
                            {EntityType:'settings',EntityId:settingsId,Revision:1,ContentJson:JSON.stringify({
                                registry:defaultSettings,channels:{kiosk:{galleryIntervalSeconds:22,commercial:commercialOnKiosk}}
                            })},
                            {EntityType:'campaign',EntityId:campaignId,Revision:1,ContentJson:JSON.stringify({
                                enabled:true,channels:['mobile'],placeIds:[],asset
                            })},
                            {EntityType:'campaign',EntityId:allCampaignId,Revision:1,ContentJson:JSON.stringify({
                                name:'All channels promotion',kind:'featured',enabled:true,channels,placeIds:[],priority:0,
                                startsAt:'2026-01-01T00:00:00.000Z',endsAt:'2027-01-01T00:00:00.000Z'
                            })},
                            {EntityType:'service',EntityId:serviceId,Revision:1,ContentJson:JSON.stringify({
                                kind:'parking',names:{vi:'Dịch vụ thử'},channels,active:true,placeIds:[],resources:[],actions:[]
                            })},
                            ...placeDrafts
                        );
                        if(query.includes('FROM dbo.ActiveReleases')) return result(...[working.heads.get(p.channel)].filter(Boolean));
                        if(query.includes('FROM dbo.ContentReleases')) return result(...[working.releases.get(p.id)].filter(Boolean));
                        if(query.includes('FROM dbo.ContentReleaseAssets')) return result(...(working.pins.get(p.id)??[]));
                        if(query.includes('FROM dbo.CampaignSuppressions')) return result();
                        if(query.includes('FROM dbo.ImageReviews')) {
                            assert.deepEqual([p.asset,p.revision],[assetId,1]);
                            return result({Decision:assetApproved?'approve':'reject'});
                        }
                        if(query.includes('SELECT r.Bytes AS bytes')) return result({
                            bytes:assetBytes,sizeBytes:assetBytes.length,sha256:createHash('sha256').update(assetBytes).digest('hex')
                        });
                        if(query.includes('FROM dbo.AdminUsers')) return reviewerActive?result({Id:1}):result();
                        assert.equal(exclusive,true);
                        assert.equal(p.site,'default');
                        if(query.includes('INSERT dbo.ContentReleases')) {
                            assert.ok(channels.includes(p.channel));
                            working.releases.set(p.id,{ReleaseId:p.id,ChannelId:p.channel,ExpectedHead:p.expected,Label:p.label,
                                ContentHash:p.hash,SnapshotJson:p.json,State:'candidate',CreatedBy:p.actor,ReviewedBy:null,
                                CreatedAt:new Date(),RunAt:null,RestoredFrom:p.restore});
                        } else if(query.includes('INSERT dbo.ContentReleaseAssets')) {
                            working.pins.set(p.id,JSON.parse(p.assets).map((ref:typeof asset)=>({AssetId:ref.assetId,AssetRevision:ref.revision})));
                        } else if(query.includes('INSERT dbo.AuditLogs')) {
                            if(failPinnedAudit&&working.pins.has(p.id)) throw new PortalError(503,'AUDIT_FAILURE','Fixture audit failure');
                            working.audits.push(p);
                        }
                        else if(query.includes("SET State='approved'")) Object.assign(working.releases.get(p.id)!,{State:'approved',ReviewedBy:p.actor});
                        else if(query.includes("SET State='scheduled'")) Object.assign(working.releases.get(p.id)!,{State:'scheduled',RunAt:p.runAt});
                        else if(query.includes('INSERT dbo.ActiveReleases')) {
                            working.heads.set(p.channel,{ReleaseId:p.id,Revision:p.revision});
                            working.releases.get(p.id)!.State='published';
                        } else assert.fail(query);
                        return result();
                    }
                };
            }
        };
    }} as unknown as Options['pool'];
    return {repository:createPortalV3Repository({pool,sql,site:'default',assertDatabase:async()=>{}}),
        state:()=>state,stats,setAssetApproval:(approved:boolean)=>{assetApproved=approved;},
        setReviewerActive:(active:boolean)=>{reviewerActive=active;},setPinnedAuditFailure:(fail:boolean)=>{failPinnedAudit=fail;}};
}

async function server(t:TestContext,commercialOnKiosk=false,placeDrafts:Params[]=[]) {
    const db=database(commercialOnKiosk,placeDrafts),app=express();
    let clock=new Date('2026-06-01T12:00:00.000Z');
    app.use(express.json());
    registerPortalV3Routes(app,{repository:db.repository,site:'default',now:()=>clock,requireAdmin(req,res,next) {
        const actor=req.get('x-test-actor')??'editor';
        const permissions=['releases:view',actor==='editor'?'releases:create':'releases:approve'];
        if(!canAccessPortal(req.method,req.originalUrl,permissions)) {
            res.status(403).json({error:'Permission denied'});return;
        }
        Object.assign(req,{admin:{role:'admin',sub:actor},adminAccount:{role:'operator',permissions},adminAuthMode:'database'});
        next();
    }});
    const http=app.listen(0,'127.0.0.1');
    t.after(()=>new Promise<void>(resolve=>http.close(()=>resolve())));
    await once(http,'listening');
    const address=http.address();assert.ok(address&&typeof address!=='string');
    const origin=`http://127.0.0.1:${address.port}`;
    const post=async(suffix:string,body:object,actor='editor',writeOrigin=origin)=>{
        const response=await fetch(origin+path+suffix,{method:'POST',
            headers:{'Content-Type':'application/json',origin:writeOrigin,'x-test-actor':actor},body:JSON.stringify(body)});
        return {status:response.status,body:await response.json()};
    };
    const bootstrap=async(channel:typeof channels[number])=>{
        const response=await fetch(`${origin}/api/v1/sites/default/channels/${channel}/bootstrap`);
        assert.equal(response.status,200);
        const {releaseId,revision,galleryIntervalMs,capabilities}=await response.json();
        return {releaseId,revision,galleryIntervalMs,campaigns:capabilities.campaigns};
    };
    const publicItems=async(channel:typeof channels[number],kind:'services'|'campaigns')=>{
        const response=await fetch(`${origin}/api/v1/sites/default/channels/${channel}/${kind}`);
        assert.equal(response.status,200);
        return (await response.json()).items.map((item:Params)=>item.id);
    };
    const publicPlace=async(id:string)=>{
        const response=await fetch(`${origin}/api/v1/sites/default/channels/web/places/${id}`);
        assert.equal(response.status,200);
        return (await response.json()).place;
    };
    return {...db,post,bootstrap,publicItems,publicPlace,setClock:(instant:string)=>{clock=new Date(instant);}};
}

type Target={id:string;digest:string};
const payload=(releases:Target[])=>({digest:releases[0].digest,targets:releases.map(({id,digest})=>({id,digest}))});

test('published snapshots preserve both schedule shapes and expose the first opening to public clients',async t=>{
    const futureId='00000000-0000-4000-8000-000000000031',legacyId='00000000-0000-4000-8000-000000000032';
    const weekly={mon:[{open:'18:00',close:'22:00'}]};
    const startsAt='2026-06-01T12:15:00.123Z';
    const legacySchedule={weekly,exceptions:[],temporaryClosures:[],closingSoonMinutes:30};
    const futureSchedule={...legacySchedule,startsAt};
    const db=await server(t,false,[[futureId,futureSchedule],[legacyId,legacySchedule]].map(([id,schedule])=>({
        EntityType:'place',EntityId:id,Revision:1,ContentJson:JSON.stringify({names:{vi:'Fixture place'},schedule})
    })));
    const created=await db.post('',{channel:'web',label:'Opening schedules',expectedRevision:0});
    assert.equal(created.status,200);
    const {id,digest}=created.body;
    const snapshot=JSON.parse(db.state().releases.get(id)!.SnapshotJson);
    assert.deepEqual(snapshot.places.map((place:Params)=>place.schedule),[futureSchedule,legacySchedule]);
    assert.equal(digest,snapshotDigest({channel:'web',expectedRevision:0,restoredFrom:null,snapshot}));
    assert.equal((await db.post(`/${id}/approve`,{digest},'reviewer')).status,200);
    assert.equal((await db.post(`/${id}/publish`,{digest},'reviewer')).status,200);
    assert.deepEqual((await db.publicPlace(futureId)).openingStatus,{
        state:'closed',nextChangeAt:startsAt,asOf:'2026-06-01T12:00:00.000Z'
    });
    assert.equal((await db.publicPlace(legacyId)).openingStatus.state,'open');
    db.setClock(startsAt);
    assert.equal((await db.publicPlace(futureId)).openingStatus.state,'open');
});

test('bulk creation uses all revisions and rolls back candidates, assets and audit together',async t=>{
    const db=await server(t);
    assert.equal((await db.post('',{...create,expectedRevisions:{web:0,kiosk:0}})).status,400);
    assert.equal((await db.post('',{...create,restoreId:null})).status,400);
    assert.equal((await db.post('',{...create,expectedRevisions:{...revisions,mobile:1}})).body.code,'RELEASE_CHANGED');
    assert.equal(db.state().releases.size,0);
    db.setAssetApproval(false);
    assert.equal((await db.post('',create)).body.code,'ASSET_NOT_APPROVED');
    assert.equal(db.stats.rollbacks,2);
    assert.equal(db.state().releases.size,0);
    assert.equal(db.state().pins.size,0);
    assert.equal(db.state().audits.length,0);
    db.setAssetApproval(true);
    db.setPinnedAuditFailure(true);
    assert.equal((await db.post('',create)).body.code,'AUDIT_FAILURE');
    assert.equal(db.state().releases.size,0);
    assert.equal(db.state().pins.size,0);
    assert.equal(db.state().audits.length,0);
    db.setPinnedAuditFailure(false);
    const saved=await db.post('',create);
    assert.equal(saved.status,200);
    assert.deepEqual(saved.body.releases.map((r:Params)=>r.channel),channels);
    assert.equal(new Set(saved.body.releases.map((r:Params)=>r.id)).size,3);
    assert.equal(db.stats.commits,1);
    assert.equal(db.state().audits.length,3);
    const [,kiosk,mobile]=saved.body.releases;
    assert.equal(JSON.parse(db.state().releases.get(kiosk.id)!.SnapshotJson).settings.galleryIntervalSeconds,22);
    assert.deepEqual(db.state().pins.get(mobile.id),[{AssetId:assetId,AssetRevision:1}]);
});

test('bulk actions validate the anchor, target channels, authorization and stored pins',async t=>{
    const db=await server(t);
    const {body:{releases}}=await db.post('',create);
    assert.ok(releases);
    const action=`/${releases[0].id}/approve`;
    const body=payload(releases);
    const [,kiosk,mobile]=body.targets;
    const secondWeb=await db.post('',{channel:'web',label:'Other web',expectedRevision:0});
    assert.equal(secondWeb.status,200);
    assert.equal((await db.post(action,body)).status,403);
    assert.equal((await db.post(action,body,'reviewer','https://foreign.test')).status,403);
    assert.equal((await db.post(action,{...body,targets:[kiosk,mobile]},'reviewer')).status,400);
    assert.equal((await db.post(action,{...body,targets:[secondWeb.body,kiosk,mobile].map(({id,digest})=>({id,digest}))},'reviewer')).status,400);
    assert.equal((await db.post(action,{...body,digest:kiosk.digest},'reviewer')).status,400);
    assert.equal((await db.post(action,{...body,targets:[body.targets[0],kiosk,kiosk]},'reviewer')).status,400);
    assert.equal((await db.post(action,{...body,targets:[body.targets[0],kiosk,{id:secondWeb.body.id,digest:secondWeb.body.digest}]},'reviewer')).status,400);
    assert.equal((await db.post(`/${releases[0].id}/schedule`,{...body,runAt:'2099-01-01T00:00:00Z'},'reviewer')).status,400);
    assert.equal((await db.post(action,{...body,targets:[body.targets[0],kiosk,{...mobile,digest:'0'.repeat(64)}]},'reviewer')).body.code,'HASH_CHANGED');
    db.state().releases.get(mobile.id)!.RestoredFrom=campaignId;
    assert.equal((await db.post(action,body,'reviewer')).status,400);
    db.state().releases.get(mobile.id)!.RestoredFrom=null;
    db.state().pins.delete(mobile.id);
    assert.equal((await db.post(action,body,'reviewer')).body.code,'RELEASE_INTEGRITY');
    assert.deepEqual([...db.state().releases.values()].map(row=>row.State),Array(4).fill('candidate'));
});

test('bulk create, approve and publish update all public bootstraps only after successful publication',async t=>{
    const db=await server(t);
    const created=await db.post('',create);
    assert.equal(created.status,200);
    const {releases}=created.body;
    const [web,,mobile]=releases;
    const approve=`/${web.id}/approve`,publish=`/${web.id}/publish`,body=payload(releases);
    db.state().releases.get(mobile.id)!.CreatedBy='reviewer';
    assert.equal((await db.post(approve,body,'reviewer')).body.code,'REVIEWER_REQUIRED');
    assert.deepEqual([...db.state().releases.values()].map(row=>row.State),Array(3).fill('candidate'));
    assert.equal(db.state().audits.length,3);
    db.state().releases.get(mobile.id)!.CreatedBy='editor';
    const approved=await db.post(approve,body,'reviewer');
    assert.equal(approved.status,200);
    assert.deepEqual(approved.body.releases.map((r:Params)=>r.state),Array(3).fill('approved'));
    assert.deepEqual(await db.post(approve,body,'reviewer'),approved);
    assert.equal(db.state().audits.length,6);
    db.state().heads.set('mobile',{ReleaseId:campaignId,Revision:1});
    assert.equal((await db.post(publish,body,'reviewer')).body.code,'RELEASE_CHANGED');
    assert.deepEqual([...db.state().heads.keys()],['mobile']);
    db.state().heads.delete('mobile');
    db.setReviewerActive(false);
    assert.equal((await db.post(publish,body,'reviewer')).body.code,'APPROVAL_REVOKED');
    db.setReviewerActive(true);
    db.setAssetApproval(false);
    assert.equal((await db.post(publish,body,'reviewer')).body.code,'ASSET_NOT_APPROVED');
    assert.equal(db.state().heads.size,0);
    assert.deepEqual([...db.state().releases.values()].map(row=>row.State),Array(3).fill('approved'));
    assert.equal(db.state().audits.length,6);
    for(const channel of channels) {
        assert.deepEqual(await db.bootstrap(channel),{releaseId:null,revision:0,galleryIntervalMs:10000,campaigns:false});
    }
    db.setAssetApproval(true);
    const published=await db.post(publish,body,'reviewer');
    assert.deepEqual(published,{status:200,body:{heads:releases.map((r:Params)=>({channel:r.channel,releaseId:r.id,revision:1}))}});
    for(const {channel,id} of releases) {
        assert.deepEqual(await db.bootstrap(channel),{releaseId:id,revision:1,
            galleryIntervalMs:channel==='kiosk'?22000:10000,campaigns:channel!=='kiosk'});
    }
    assert.deepEqual(await db.post(publish,{...body,targets:[...body.targets].reverse()},'reviewer'),published);
    assert.equal(db.state().audits.length,9);
});

test('shared services and campaigns are returned on all three public channels after a bulk release',async t=>{
    const db=await server(t,true);
    const created=await db.post('',create);
    assert.equal(created.status,200);
    const {releases}=created.body;
    const anchor=`/${releases[0].id}`,body=payload(releases);
    assert.equal((await db.post(anchor+'/approve',body,'reviewer')).status,200);
    assert.equal((await db.post(anchor+'/publish',body,'reviewer')).status,200);
    for(const channel of channels) {
        assert.deepEqual(await db.publicItems(channel,'services'),[serviceId]);
        assert.deepEqual(await db.publicItems(channel,'campaigns'),[allCampaignId]);
    }
});

test('single approval and scheduling still use the existing request and response shapes',async t=>{
    const db=await server(t);
    const saved=await db.post('',{channel:'web',label:'Scheduled update',expectedRevision:0});
    assert.equal(saved.body.channel,'web');
    const scope=`/${saved.body.id}`,digest=saved.body.digest;
    assert.equal((await db.post(scope+'/approve',{digest},'reviewer')).body.state,'approved');
    const runAt='2099-01-01T00:00:00.000Z';
    const scheduled=await db.post(scope+'/schedule',{digest,runAt},'reviewer');
    assert.equal(scheduled.status,200);
    assert.equal(scheduled.body.state,'scheduled');
    assert.equal(scheduled.body.runAt,runAt);
    assert.equal(db.state().heads.size,0);
});
