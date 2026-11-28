import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import test, {type TestContext} from 'node:test';
import express from 'express';
import sql from 'mssql';
import {hashJson} from '../releases/manifest';
import {emptyRuntimeConfigData} from '../runtimeConfig/runtimeConfigDraft';
import {registerStagingPublicationLeaseRoutes} from './stagingPublicationLeaseRoutes';

const path='/api/admin/staging-publications/retention-leases';
const start=Date.parse('2026-11-24T07:00:00.000Z');
const data=emptyRuntimeConfigData();
// The historical digest must survive the read path adding the optional templates array.
const manifest={schemaVersion:1,assets:[],runtime:{draftRevision:0,dataSha256:hashJson(data),data}};
const manifestSha256=hashJson(manifest);
const acquire=()=>({publicationRevision:1,manifestSha256,ttlSeconds:60,idempotencyKey:randomUUID()});

type Row=Record<string,any>;
function store({database='MappedIn3DModels_STG',enabled=true,hasLeaseSchema=true}={}) {
    const state={now:start,connections:0,head:2,manifestJson:JSON.stringify(manifest),writes:0};
    const leases=new Map<string,Row>();
    const receipts=new Map<string,Row>();
    const lockModes:string[]=[];
    let lockTail=Promise.resolve();
    const pool={transaction(){
        let release=()=>{};
        return {
            async begin(level:number){assert.equal(level,sql.ISOLATION_LEVEL.SERIALIZABLE);},
            async commit(){release();},async rollback(){release();},
            request(){
                const bindings:Row={};
                const request={
                    input(key:string,_type:unknown,value:unknown){bindings[key]=value;return request;},
                    async query(query:string) {
                        if(query.includes('DB_NAME()')) return {recordset:[{db:database,id:2,sourceId:1}]};
                        if(query.includes('sp_getapplock')) {
                            const mode=query.match(/@LockMode=N'(Shared|Exclusive)'/)?.[1];
                            assert.ok(mode);
                            lockModes.push(mode);
                            const previous=lockTail;
                            lockTail=new Promise<void>(resolve=>{release=resolve;});
                            await previous;
                            return {recordset:[{lockStatus:0}]};
                        }
                        if(query.includes('OBJECT_ID')) return {recordset:[{head:1,versions:2,
                            leases:hasLeaseSchema?3:null,requests:hasLeaseSchema?4:null}]};
                        if(query.includes('SYSUTCDATETIME()')) return {recordset:[{asOf:new Date(state.now)}]};
                        if(query.includes('FROM dbo.MapPreviewState'))
                            return {recordset:[{currentRevision:state.head}]};
                        if(query.includes('FROM dbo.MapPreviewVersions'))
                            return {recordset:[{Revision:bindings.revision,ManifestJson:state.manifestJson,
                                ManifestSha256:manifestSha256}]};
                        const {leaseId,asOf,ttlSeconds,expectedLeaseRevision,requestId,requestSha256,
                            publicationRevision,manifestSha256:digest,ownerAdminId,leaseRevision}=bindings;
                        if(query.includes('INSERT dbo.MapPreviewLeaseRequests')) {
                            state.writes++;
                            assert.ok(!receipts.has(requestId));
                            receipts.set(requestId,{leaseId,requestSha256,appliedLeaseRevision:leaseRevision});
                            return {rowsAffected:[1]};
                        }
                        if(query.includes('FROM dbo.MapPreviewLeaseRequests'))
                            return {recordset:[receipts.get(requestId)].filter(Boolean)};
                        if(query.includes('INSERT dbo.MapPreviewLeases')) {
                            state.writes++;
                            assert.match(query,/DATEADD\(SECOND,\s*@ttlSeconds,\s*@asOf\)/i);
                            const row={leaseId,publicationRevision,manifestSha256:digest,ownerAdminId,
                                leaseRevision:1,expiresAtUtc:new Date(+asOf+ttlSeconds*1000)};
                            leases.set(leaseId,row);
                            return {recordset:[row]};
                        }
                        if(query.includes('UPDATE dbo.MapPreviewLeases')) {
                            assert.match(query,/LeaseRevision\s*=\s*@expectedLeaseRevision/);
                            assert.match(query,/ExpiresAtUtc\s*>\s*@asOf/);
                            assert.match(query,/CASE WHEN ExpiresAtUtc>DATEADD/);
                            const row=leases.get(leaseId);
                            if(row?.leaseRevision!==expectedLeaseRevision||row.expiresAtUtc<=asOf) return {recordset:[]};
                            state.writes++;
                            const next={...row,leaseRevision:row.leaseRevision+1,
                                expiresAtUtc:new Date(Math.max(+row.expiresAtUtc,+asOf+ttlSeconds*1000))};
                            leases.set(leaseId,next);
                            return {recordset:[next]};
                        }
                        if(query.includes('FROM dbo.MapPreviewLeases'))
                            return {recordset:[leases.get(leaseId)].filter(Boolean)};
                        throw new Error('Unexpected query '+query);
                    }
                };
                return request;
            }
        };
    }} as unknown as sql.ConnectionPool;
    return {state,leases,receipts,lockModes,dependencies:{sql,enabled:()=>enabled,async getDbConnection(){
        state.connections++;
        return pool;
    }}};
}

async function host(t:TestContext,database=store()) {
    const app=express();
    app.use(express.json());
    registerStagingPublicationLeaseRoutes(app,{...database.dependencies,requireAdmin(req,res,next){
        const identity=req.get('x-test-admin');
        if(!identity) {res.sendStatus(401);return;}
        Object.assign(req,{admin:{sub:'operator-'+identity,role:'admin'},
            adminAuthMode:identity==='legacy'?'legacy':'database',
            adminAccount:{id:identity==='other'?2:1,isActive:true,mustChangePassword:identity==='password'}});
        next();
    }});
    const server=app.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())));
    const address=server.address();
    assert(address&&typeof address==='object');
    const base='http://127.0.0.1:'+address.port;
    return async (suffix:string,body?:unknown,{identity='operator',origin=base}={})=>{
        const headers:Record<string,string>={'Content-Type':'application/json',Origin:origin};
        if(identity) headers['X-Test-Admin']=identity;
        const response=await fetch(base+path+suffix,{method:body===undefined?'GET':'POST',
            headers,body:body===undefined?undefined:JSON.stringify(body)});
        return {status:response.status,body:(await response.text()).replace(/^Unauthorized$/,'null'),
            noStore:response.headers.get('cache-control')};
    };
}

const json=(response:Awaited<ReturnType<Awaited<ReturnType<typeof host>>>>)=>JSON.parse(response.body);

test('creates, renews and replays the same durable lease across route instances',async t=>{
    const database=store();
    const first=await host(t,database);
    const second=await host(t,database);
    const command=acquire();
    const created=await first('',command);
    assert.equal(created.status,201,created.body);
    assert.equal(created.noStore,'no-store');
    const {leaseId,...lease}=json(created);
    assert.deepEqual(lease,{mode:'staging-publication-retention-lease',publicRuntimeAllowed:false,status:'active',
        publicationRevision:1,manifestSha256,leaseRevision:1,asOfUtc:new Date(start).toISOString(),
        expiresAtUtc:new Date(start+60000).toISOString(),appliedLeaseRevision:1,replayed:false});
    const id='/'+leaseId;
    assert.equal(json(await second(id)).leaseRevision,1);
    database.state.now+=20000;
    const renewal={...acquire(),expectedLeaseRevision:1};
    const renewed=await second(id+'/renew',renewal);
    assert.equal(renewed.status,200,renewed.body);
    assert.equal(json(renewed).leaseRevision,2);
    assert.equal(json(renewed).expiresAtUtc,new Date(start+80000).toISOString());
    assert.equal(json(await first(id+'/renew',renewal)).replayed,true);
    const replay=json(await second('',command));
    assert.equal(replay.appliedLeaseRevision,1);
    assert.equal(replay.leaseRevision,2);
    assert.equal(database.state.writes,4);
    assert.equal(json(await second('',{...command,ttlSeconds:61})).code,'PUBLICATION_LEASE_REQUEST_CONFLICT');
    assert.equal(json(await first(id+'/renew',{...renewal,idempotencyKey:randomUUID()})).code,
        'PUBLICATION_LEASE_REVISION_CONFLICT');
    database.state.now=start+80000;
    assert.equal(json(await second(id)).status,'expired');
    assert.equal(json(await first(id+'/renew',{...acquire(),expectedLeaseRevision:2})).code,
        'PUBLICATION_LEASE_EXPIRED');
    assert.equal(json(await second(id+'/renew',renewal)).status,'expired');
    assert.equal(database.state.writes,4);
});

test('rejects invalid, future, mismatched and tampered publication lease bindings',async t=>{
    const database=store();
    const request=await host(t,database);
    for(const input of [{ttlSeconds:29},{ttlSeconds:901},{ttlSeconds:30.5},{publicationRevision:0},
        {expiresAtUtc:new Date(start).toISOString()},{channelId:'production'}, {manifestSha256:'no'}]) {
        assert.equal((await request('',{...acquire(),...input})).status,400);
    }
    assert.equal(database.state.connections,0);
    assert.equal(json(await request('',{...acquire(),publicationRevision:3})).code,'PUBLICATION_NOT_FOUND');
    assert.equal(json(await request('',{...acquire(),manifestSha256:'f'.repeat(64)})).code,
        'PUBLICATION_LEASE_BINDING_CONFLICT');
    const created=json(await request('',acquire()));
    const id='/'+created.leaseId;
    assert.equal(json(await request(id+'/renew',{...acquire(),publicationRevision:2,expectedLeaseRevision:1})).code,
        'PUBLICATION_LEASE_BINDING_CONFLICT');
    assert.equal(json(await request(id,undefined,{identity:'other'})).code,'PUBLICATION_LEASE_NOT_FOUND');
    assert.equal(json(await request(id+'/renew',{...acquire(),expectedLeaseRevision:1},{identity:'other'})).code,
        'PUBLICATION_LEASE_NOT_FOUND');
    database.state.manifestJson=JSON.stringify({...manifest,templates:[]});
    assert.equal(json(await request(id)).code,'PUBLICATION_INTEGRITY');
    assert.equal(json(await request('',acquire())).code,'PUBLICATION_INTEGRITY');
    assert.equal(database.state.writes,2);
});

test('serializes duplicate creates and competing renewal CAS across route instances',async t=>{
    const database=store();
    const first=await host(t,database);
    const second=await host(t,database);
    const command=acquire();
    const creates=await Promise.all([first('',command),second('',command)]);
    assert.deepEqual(creates.map(result=>result.status).sort(),[200,201]);
    const [lease,retry]=creates.map(json);
    assert.equal(lease.leaseId,retry.leaseId);
    assert.equal(database.leases.size,1);
    const pathToRenew='/'+lease.leaseId+'/renew';
    const candidate={...acquire(),ttlSeconds:30,expectedLeaseRevision:1};
    const renewals=await Promise.all([first(pathToRenew,candidate),
        second(pathToRenew,{...candidate,idempotencyKey:randomUUID()})]);
    const winner=renewals.find(result=>result.status===200);
    const loser=renewals.find(result=>result.status===409);
    assert.ok(winner&&loser);
    assert.equal(json(winner).leaseRevision,2);
    assert.equal(json(winner).expiresAtUtc,lease.expiresAtUtc);
    assert.equal(json(loser).code,'PUBLICATION_LEASE_REVISION_CONFLICT');
    assert.equal(database.receipts.size,2);
    assert.equal(database.state.writes,4);
    assert.equal((await second('/'+lease.leaseId)).status,200);
    assert.deepEqual(database.lockModes,['Exclusive','Exclusive','Exclusive','Exclusive','Shared']);
});

test('lease routes require staging, database-admin authentication, and same-origin writes',async t=>{
    const database=store();
    const request=await host(t,database);
    assert.equal((await request('',acquire(),{identity:''})).status,401);
    assert.equal((await request('',acquire(),{identity:'legacy'})).status,403);
    assert.equal((await request('',acquire(),{identity:'password'})).status,403);
    assert.equal(json(await request('',acquire(),{origin:'https://another.example'})).code,'SAME_ORIGIN_REQUIRED');
    assert.equal((await request('?ttlSeconds=60',acquire())).status,400);
    assert.equal(database.state.connections,0);
    const disabled=await host(t,store({enabled:false}));
    assert.equal(json(await disabled('',acquire())).code,'PUBLICATION_LEASE_DISABLED');
    const source=await host(t,store({database:'MappedIn3DModels'}));
    assert.equal(json(await source('',acquire())).code,'STAGING_ONLY');
    const missing=await host(t,store({hasLeaseSchema:false}));
    assert.equal(json(await missing('',acquire())).code,'PUBLICATION_LEASE_SCHEMA_REQUIRED');
});
