import assert from 'node:assert/strict';
import test from 'node:test';
import {registerProviderRoutes} from './providerRoutes';

function setup() {
    const routes=new Map<string,Function>(), calls:string[]=[];
    const app={get:(path:string,_auth:Function,handler:Function)=>routes.set('GET '+path,handler),
        post:(path:string,_auth:Function,handler:Function)=>routes.set('POST '+path,handler)};
    registerProviderRoutes(app as any,{requireAdmin:(()=>{}) as any,providerRepository:{
        overview:async()=>{calls.push('overview');return {profiles:[]};},
        previewMapping:async()=>{calls.push('preview');return {digest:'fixture'};},
        applyMapping:async()=>{calls.push('apply');return {};},
        reconcile:async()=>{calls.push('reconcile');return {outcomes:[]};},
        restPull:async(key:string,body:unknown,actor:string)=>{
            calls.push('rest-pull');return {key,body,actor};
        }
    } as any});
    const request={admin:{role:'admin',sub:'operator'},adminAuthMode:'database',adminAccount:{mustChangePassword:false},
        get:(key:string)=>key==='origin'?'http://localhost':key==='host'?'localhost':undefined,
        protocol:'http',query:{},params:{key:'fixture'},body:{},method:'POST',route:{path:'test'}};
    async function invoke(method:string,path:string,overrides:Record<string,unknown>={}) {
        let code=200,payload:unknown;
        const res={set:()=>res,status:(value:number)=>{code=value;return res;},json:(value:unknown)=>{payload=value;return res;}};
        await routes.get(method+' /api/admin/v3/providers'+path)!({...request,...overrides},res);
        return {code,payload};
    }
    return {invoke,calls};
}

test('provider routes require a verified database admin and same-origin writes',async()=>{
    const {invoke,calls}=setup();
    assert.equal((await invoke('GET','/overview',{adminAuthMode:'env'})).code,403);
    assert.equal((await invoke('POST','/mapping/preview',{get:()=>undefined})).code,403);
    assert.equal((await invoke('POST','/:key/reconcile',{adminAccount:{mustChangePassword:true}})).code,403);
    assert.deepEqual(calls,[]);
    assert.equal((await invoke('GET','/overview')).code,200);
    assert.equal((await invoke('POST','/mapping/preview')).code,200);
    assert.equal((await invoke('POST','/:key/reconcile')).code,202);
    assert.deepEqual(calls,['overview','preview','reconcile']);
});

test('REST pull uses the authenticated provider route and rejects arbitrary request fields',async()=>{
    const {invoke,calls}=setup(),path='/:key/rest-pull';
    const body={runId:'00000000-0000-4000-8000-000000000002',expectedRevision:1,scenario:'snapshot'};
    assert.equal((await invoke('POST',path,{body,adminAuthMode:'env'})).code,403);
    assert.equal((await invoke('POST',path,{body,get:()=>undefined})).code,403);
    assert.equal((await invoke('POST',path,{body,adminAccount:{mustChangePassword:true}})).code,403);
    assert.equal((await invoke('POST',path,{body,query:{url:'http://invalid.test'}})).code,400);
    for(const extra of [{url:'http://invalid.test'},{headers:{authorization:'secret'}},{redirect:'follow'},{events:[]}]) {
        assert.equal((await invoke('POST',path,{body:{...body,...extra}})).code,400);
    }
    assert.equal((await invoke('POST',path,{body,params:{key:'http://invalid.test'}})).code,400);
    assert.equal((await invoke('POST',path,{body:{...body,scenario:'http://invalid.test'}})).code,400);
    assert.deepEqual(calls,[]);
    assert.deepEqual(await invoke('POST',path,{body}),{code:202,payload:{key:'fixture',body,actor:'operator'}});
    assert.deepEqual(calls,['rest-pull']);
});
