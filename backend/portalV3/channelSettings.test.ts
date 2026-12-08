import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';
import express from 'express';
import {canAccessPortal} from '../auth/portalPermissions';
import {createPortalV3Repository} from './repository';
import {registerPortalV3Routes} from './routes';
import {channels,defaultSettings} from './model';

type RepositoryOptions = Parameters<typeof createPortalV3Repository>[0];
type Row = {EntityId:string;Revision:number;ContentJson:string};

function settingsDatabase() {
    let row:Row|undefined, failAudit=false, draftWrites=0;
    const audits:Record<string,any>[]=[];
    const sql={ISOLATION_LEVEL:{SERIALIZABLE:4},NVarChar:()=>null,VarChar:()=>null} as unknown as RepositoryOptions['sql'];
    const pool={transaction() {
        let previous:typeof row, auditCount:number, exclusive=false;
        return {
            async begin(level:number) {assert.equal(level,4);previous=row;auditCount=audits.length;},
            async commit() {},
            async rollback() {row=previous;audits.length=auditCount;},
            request() {
                const inputs:Record<string,any>={};
                return {
                    input(key:string,_type:unknown,value:unknown) {inputs[key]=value;return this;},
                    async query(query:string) {
                        const result=(...recordset:unknown[])=>({recordset});
                        if(query.includes('sp_getapplock')) {
                            exclusive=query.includes("@LockMode=N'Exclusive'");
                            return result({lockStatus:0});
                        }
                        assert.equal(inputs.kind,'settings');
                        assert.equal(inputs.site,'default');
                        if(query.includes('FROM dbo.ContentDrafts')) return row?result(row):result();
                        assert.equal(exclusive,true);
                        if(query.includes('INSERT dbo.AuditLogs')) {
                            if(failAudit) throw new Error('fixture audit failure');
                            audits.push(inputs);
                            return result();
                        }
                        assert.match(query,/INSERT dbo\.ContentDrafts/);
                        assert.equal(inputs.revision,(row?.Revision??0)+1);
                        draftWrites++;
                        row={EntityId:inputs.id,Revision:inputs.revision,ContentJson:inputs.json};
                        return result();
                    }
                };
            }
        };
    }} as unknown as RepositoryOptions['pool'];
    const repository=createPortalV3Repository({pool,sql,site:'default',assertDatabase:async()=>{}});
    return {repository,audits,draftWrites:()=>draftWrites,failAudit:()=>{failAudit=true;}};
}

test('bulk settings route applies one draft revision and protects mixed values',async t=>{
    const db=settingsDatabase();
    const app=express();app.use(express.json());
    registerPortalV3Routes(app,{repository:db.repository,site:'default',requireAdmin(req,_res,next) {
        const permissions=['runtime-settings:view','runtime-settings:edit','releases:view','releases:create'];
        if(!canAccessPortal(req.method,req.originalUrl,permissions)) {
            _res.status(403).json({error:'Permission denied'});return;
        }
        Object.assign(req,{admin:{role:'admin',sub:'editor'},adminAccount:{role:'operator',permissions},adminAuthMode:'database'});next();
    }});
    const server=app.listen(0,'127.0.0.1');
    t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
    await once(server,'listening');
    const address=server.address();assert.ok(address&&typeof address!=='string');
    const origin=`http://127.0.0.1:${address.port}`,admin='/api/admin/v3';
    async function request(path:string,body?:object,writeOrigin=origin) {
        const response=await fetch(origin+path,body&&{method:'POST',headers:{'Content-Type':'application/json',origin:writeOrigin},body:JSON.stringify(body)});
        return {status:response.status,body:await response.json()};
    }
    const settings=(target:string)=>`${admin}/settings/${target==='all'?'web?scope=all':target}`;
    const initial=await request(settings('all'));
    assert.equal(initial.status,200);
    assert.equal(initial.body.revision,0);
    assert.equal(initial.body.mixed,false);
    const kiosk={...defaultSettings,galleryIntervalSeconds:22,commercial:false};
    assert.equal((await request(settings('kiosk'),{expectedRevision:0,value:kiosk})).status,200);
    const mixed=await request(settings('all'));
    assert.equal(mixed.body.revision,1);
    assert.equal(mixed.body.mixed,true);
    assert.deepEqual(mixed.body.channelValues,[
        {channel:'web',galleryIntervalSeconds:10,commercial:true},
        {channel:'kiosk',galleryIntervalSeconds:22,commercial:false},
        {channel:'mobile',galleryIntervalSeconds:10,commercial:true}
    ]);
    const value={...defaultSettings,galleryIntervalSeconds:17,commercial:false,locales:['vi','en']};
    const change={expectedRevision:1,value};
    assert.equal((await request(settings('all'),change)).body.code,'SETTINGS_MIXED_CHANNELS');
    assert.equal((await request(settings('all'),{...change,overwriteMixed:'true'})).status,400);
    assert.equal((await request(settings('all'),{...change,overwriteMixed:true},'https://foreign.test')).status,403);
    assert.equal(db.draftWrites(),1);
    const saved=await request(settings('all'),{...change,overwriteMixed:true});
    assert.equal(saved.status,200);
    assert.equal(saved.body.revision,2);
    assert.equal(saved.body.mixed,false);
    for(const target of channels) {
        const result=await request(settings(target));
        assert.deepEqual(result,{status:200,body:{id:saved.body.id,revision:2,value}});
    }
    assert.equal((await request(settings('all'),{...change,overwriteMixed:true})).body.code,'REVISION_CHANGED');
    assert.equal(db.draftWrites(),2);
    assert.equal(db.audits.length,2);
    assert.deepEqual(new Set(Object.keys(JSON.parse(db.audits[1].after).channels)),new Set(channels));
    assert.equal((await request(`${admin}/releases?channel=all`)).status,400);
    assert.equal((await request(`${admin}/releases`,{channel:'all',expectedRevision:0,label:'Bulk'})).status,400);
    assert.equal((await request(`${admin}/settings/kiosk?scope=all`)).status,400);
    assert.equal((await request('/api/v1/sites/default/channels/all/bootstrap')).status,400);
    assert.deepEqual((await request('/api/v1/sites')).body.items[0].channels,channels);
});

test('bulk settings insert rolls back when the audit fails',async()=>{
    const db=settingsDatabase();
    db.failAudit();
    await assert.rejects(db.repository.writeSettings('all',0,defaultSettings,'editor'),/fixture audit failure/);
    assert.equal(db.draftWrites(),1);
    assert.equal(db.audits.length,0);
    assert.equal((await db.repository.getSettings('web')).revision,0);
});
