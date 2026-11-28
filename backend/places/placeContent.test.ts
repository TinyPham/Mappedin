import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import express from 'express';
import type {AddressInfo} from 'node:net';

function moduleUnderTest(name: string): any {
    let api: any = {};
    try { api = require(`./${name}`); } catch (error: any) {
        if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
    assert.ok(Object.keys(api).length, `${name} must implement WP06 behavior`);
    return api;
}
const keys = ['VN','EN','ZH','JA','KO','InformationVI','InformationEN','InformationZH','InformationJA','InformationKO',
    'LocationDetail_VN','LocationDetail_EN','LocationDetail_ZH','LocationDetail_JA','LocationDetail_KO','Phone','OpeningHours'];

test('content projection exposes only 17 nullable source fields without fallback', () => {
    const {projectPlaceContent} = moduleUnderTest('placeContentModel');
    const result = projectPlaceContent({VN:null,EN:'English',Name:'fallback forbidden',FloorID:'1',Phone:''});
    assert.deepEqual(Object.keys(result).sort(), [...keys].sort());
    assert.equal(result.VN,null);
    assert.equal(result.Phone,'');
    assert.equal(result.InformationVI,null);
});

test('sparse changes preserve omission and explicit null; every locale is allowed', () => {
    const {validateContentChanges,applyContentChanges,projectPlaceContent} = moduleUnderTest('placeContentModel');
    const patch = validateContentChanges({VN:null,EN:'',ZH:'中文',JA:'日本語',KO:'한국어'});
    assert.ok(!Object.prototype.hasOwnProperty.call(patch,'Phone'));
    assert.deepEqual(applyContentChanges(projectPlaceContent({VN:'cũ',Phone:'123'}),patch),
        {...projectPlaceContent({Phone:'123'}),VN:null,EN:'',ZH:'中文',JA:'日本語',KO:'한국어'});
});

test('rejects protected/unknown fields, nontext values and all overlength fields atomically', () => {
    const {validateContentChanges,PLACE_CONTENT_LIMITS} = moduleUnderTest('placeContentModel');
    assert.deepEqual(Object.keys(PLACE_CONTENT_LIMITS).sort(), [...keys].sort());
    for (const value of [{},null,[],{FloorID:'x'},{Name:'x'},{categoryIds:[]},{sourceKey:'x'},{vi:'x'},
        {EN:7},{Phone:false},{VN:undefined},{EN:{}},JSON.parse('{"__proto__":null}'),{EN:'ok',FloorID:'bad'}]) {
        assert.throws(()=>validateContentChanges(value), (e:any)=>e.status===400);
    }
    for (const [field,limit] of Object.entries(PLACE_CONTENT_LIMITS) as [string,number][]) {
        assert.equal(validateContentChanges({[field]:'x'.repeat(limit)})[field].length,limit);
        assert.throws(()=>validateContentChanges({[field]:'x'.repeat(limit+1)}), (e:any)=>e.status===400);
    }
});

test('source hash is canonical, detects null/empty and content drift', () => {
    const {hashPlaceContent,projectPlaceContent} = moduleUnderTest('placeContentModel');
    const source=projectPlaceContent({EN:'source'});
    const reversed=Object.fromEntries(Object.entries(source).reverse());
    const expected=createHash('sha256').update(JSON.stringify(Object.fromEntries(Object.keys(source).sort().map(k=>[k,source[k]])))).digest('hex');
    assert.equal(hashPlaceContent(source),expected);
    assert.equal(hashPlaceContent(reversed),expected);
    assert.notEqual(hashPlaceContent({...source,VN:''}),expected);
    assert.notEqual(hashPlaceContent({...source,EN:'new source'}),expected);
});

test('PATCH preconditions require exact revision, source hash and a strict envelope', () => {
    const {validateContentPatch} = moduleUnderTest('placeContentModel');
    const good={expectedRevision:0,expectedBaseHash:'a'.repeat(64),changes:{EN:null}};
    assert.deepEqual(validateContentPatch(good),good);
    for (const value of [null,{}, {...good,expectedRevision:-1},{...good,expectedRevision:'0'},
        {...good,expectedRevision:2147483647},{...good,expectedBaseHash:'no'},
        {...good,actor:'spoof'}, {...good,changes:{FloorID:'1'}}]) {
        assert.throws(()=>validateContentPatch(value), (e:any)=>e.status===400);
    }
});

test('repository guards database INSIDE transaction before any table access and rolls back', async () => {
    const {createPlaceContentService} = moduleUnderTest('placeContentRepository');
    const events:string[]=[];
    const tx={begin:async()=>events.push('begin'),commit:async()=>events.push('commit'),rollback:async()=>events.push('rollback'),
        request(){return {query:async(query:string)=>{events.push(query);return {recordset:[{db:'MappedIn3DModels',id:5,sourceId:5}]};}};}};
    const pool={transaction:()=>tx,request:()=>{throw Error('Guard must use transaction connection');}};
    const service=createPlaceContentService(pool as any,{ISOLATION_LEVEL:{SERIALIZABLE:4}} as any,{enabled:true});
    await assert.rejects(service.read('11111111-1111-4111-8111-111111111111','legacy-import:v1'),(e:any)=>e.code==='STAGING_ONLY');
    assert.equal(events[0],'begin');
    assert.match(events[1],/DB_NAME\(\)/);
    assert.equal(events[2],'rollback');
    assert.equal(events.length,3);
    await assert.rejects(service.patch('11111111-1111-4111-8111-111111111111','legacy-import:v1',
        {expectedRevision:0,expectedBaseHash:'a'.repeat(64),changes:{EN:'x'}},'admin'),(e:any)=>e.code==='STAGING_ONLY');
    assert.equal(events.at(-1),'rollback');
});

test('HTTP enforces admin actor, password-change gate, mandatory same-origin and strict input before database', async () => {
    const {registerPlaceContentRoutes} = moduleUnderTest('placeContentRoutes');
    const app=express(); app.use(express.json()); let connections=0;
    registerPlaceContentRoutes(app,{
        requireAdmin(req:any,res:any,next:any){
            const role=req.get('x-test-role');
            if(!role){res.status(401).json({code:'UNAUTHENTICATED'});return;}
            req.admin={role,sub:req.get('x-test-actor')||'admin'};
            req.adminAccount={mustChangePassword:req.get('x-test-password-change')==='yes'};next();
        },
        getDbConnection:async()=>{connections++;return null;},sql:{} as any,enabled:()=>true
    });
    const server=app.listen(0,'127.0.0.1'); await new Promise<void>(resolve=>server.once('listening',resolve));
    const origin=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const path='/api/admin/places/11111111-1111-4111-8111-111111111111/content?sourceKey=legacy-import:v1';
    const body=JSON.stringify({expectedRevision:0,expectedBaseHash:'a'.repeat(64),changes:{EN:'new'}});
    const send=(headers:Record<string,string>,url=path,payload=body)=>fetch(origin+url,{method:'PATCH',headers:{'content-type':'application/json',...headers},body:payload});
    try {
        assert.equal((await fetch(origin+path)).status,401);
        assert.equal((await send({'x-test-role':'viewer',origin})).status,403);
        assert.equal((await send({'x-test-role':'admin','x-test-password-change':'yes',origin})).status,403);
        for(const candidate of [undefined,'null','https://evil.example',origin.replace('http:','https:'),origin+'/path']) {
            assert.equal((await send({'x-test-role':'admin',...(candidate?{origin:candidate}:{})})).status,403);
        }
        assert.equal((await send({'x-test-role':'admin',origin,'sec-fetch-site':'cross-site'})).status,403);
        assert.equal((await send({'x-test-role':'admin',origin},path.replace('?sourceKey=legacy-import:v1',''))).status,400);
        assert.equal((await send({'x-test-role':'admin',origin},path,JSON.stringify({actor:'evil',changes:{EN:'x'}}))).status,400);
        assert.equal(connections,0);
        assert.equal((await send({'x-test-role':'admin',origin})).status,503);
        assert.equal(connections,1);
    } finally {await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
});
