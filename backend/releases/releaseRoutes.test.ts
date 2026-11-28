import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type {AddressInfo} from 'node:net';
import {registerReleaseRoutes} from './releaseRoutes';

test('release HTTP boundary denies unauthenticated, disabled, cross-site and source DB requests before any mutation',async()=>{
    const app=express();app.use(express.json());
    let enabled=false,connections=0,guardQueries=0;
    const db={transaction:()=>({begin:async()=>{},commit:async()=>{},rollback:async()=>{},request:()=>({query:async(statement:string)=>{
        guardQueries++;assert.match(statement,/^SELECT DB_NAME/);
        return {recordset:[{db:'MappedIn3DModels',id:5,sourceId:5}]};
    }})})};
    registerReleaseRoutes(app,{requireAdmin(req,res,next){
        if(req.get('x-fixture-admin')!=='yes') return void res.status(401).json({error:'Unauthorized'});
        (req as any).admin={sub:'fixture-admin'};next();
    },getDbConnection:async()=>{connections++;return db as any;},sql:{ISOLATION_LEVEL:{SERIALIZABLE:4}} as any,enabled:()=>enabled});
    const server=app.listen(0,'127.0.0.1');
    await new Promise<void>(resolve=>server.once('listening',resolve));
    const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const path='/api/admin/releases?siteId=default&channelId=staging';
    const headers={'x-fixture-admin':'yes','content-type':'application/json'};
    const body=JSON.stringify({siteId:'default',label:'Candidate',idempotencyKey:'715a93f3-813e-455c-8dfb-dc6039c70386'});
    try {
        assert.equal((await fetch(base+path)).status,401);assert.equal(connections,0);
        const disabled=await fetch(base+path,{headers});
        assert.equal(disabled.status,503);assert.equal((await disabled.json()).code,'WP05_DISABLED');assert.equal(connections,0);
        enabled=true;
        for(const extra of [{origin:'https://hostile.invalid'},{'sec-fetch-site':'cross-site'},{origin:'null'}]) {
            const denied=await fetch(base+'/api/admin/releases',{method:'POST',headers:{...headers,...extra},body});
            assert.equal(denied.status,403);
        }
        assert.equal(connections,0);
        const blocked=await fetch(base+'/api/admin/releases',{method:'POST',headers,body});
        assert.equal(blocked.status,503);assert.equal((await blocked.json()).code,'STAGING_ONLY');
        assert.equal(blocked.headers.get('cache-control'),'no-store');assert.equal(guardQueries,1);
        const bad=await fetch(base+path.replace('staging','public'),{headers});
        assert.equal(bad.status,400);assert.equal(guardQueries,1);
        const active='/api/admin/releases/active?siteId=default&channelId=staging&schemaVersion=1&capability=staging-content-reader-v1';
        assert.equal((await fetch(base+active)).status,401);
        const invalidClient=await fetch(base+active.replace('schemaVersion=1','schemaVersion=2'),{headers});
        assert.equal(invalidClient.status,409);
        assert.equal((await invalidClient.json()).code,'UNSUPPORTED_CLIENT');
        assert.equal(guardQueries,1,'Invalid active reader request never touches SQL');
        const blockedActive=await fetch(base+active,{headers});
        assert.equal(blockedActive.status,503);
        assert.equal((await blockedActive.json()).code,'STAGING_ONLY');
        assert.equal(guardQueries,2,'Active reader checks the physical STG connection');
        assert.equal((await fetch(base+'/api/admin/releases/anything',{method:'DELETE',headers})).status,404);
    } finally {await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
});
