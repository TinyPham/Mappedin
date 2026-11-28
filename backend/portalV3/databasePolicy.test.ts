import assert from 'node:assert/strict';
import test from 'node:test';
import {createPortalDatabasePolicy, OPERATIONAL_DATABASE} from './databasePolicy';

const uuid='094e6a9c-7690-4dd4-9077-9a76a3d4d5f7';
const row=(db:string,id:number,sourceId:number|null=1,stagingId:number|null=2)=>({db,id,sourceId,stagingId});
const fixture=(identity:string|null=uuid)=>({request:()=>({query:async()=>({recordset:identity?[{identity}]:[]})})}) as any;

test('default policy permits only the independent staging database', async()=>{
    const policy=createPortalDatabasePolicy();
    assert.equal(await policy.permits(fixture(),row('MappedIn3DModels_STG',2)),true);
    assert.equal(await policy.permits(fixture(),row('MappedIn3DModels',1)),false);
    assert.equal(await policy.permits(fixture(),row('MappedIn3DModels_STG',1)),false);
    assert.equal(await policy.permits(fixture(),row(OPERATIONAL_DATABASE,3)),false);
});

test('operational policy checks exact database, distinct identities and deployment marker',async()=>{
    const policy=createPortalDatabasePolicy(uuid);
    assert.equal(await policy.permits(fixture(),row(OPERATIONAL_DATABASE,3)),true);
    assert.equal(await policy.permits(fixture(),row(OPERATIONAL_DATABASE,1)),false);
    assert.equal(await policy.permits(fixture(),row(OPERATIONAL_DATABASE,2)),false);
    assert.equal(await policy.permits(fixture(),row('MappedIn3DModels_STG',2)),false);
    assert.equal(await policy.permits(fixture(null),row(OPERATIONAL_DATABASE,3)),false);
    assert.equal(await policy.permits(fixture('different'),row(OPERATIONAL_DATABASE,3)),false);
    assert.equal(await policy.permits(fixture(),row(OPERATIONAL_DATABASE.toLowerCase(),3)),false);
    assert.equal(await policy.permits(fixture(),{db:OPERATIONAL_DATABASE,id:3,sourceId:1}),false);
    assert.equal(await policy.permits({request:()=>({query:async()=>{throw Error('marker missing');}})} as any,row(OPERATIONAL_DATABASE,3)),false);
    assert.throws(()=>createPortalDatabasePolicy(''),/identity/i);
});

test('production and rehearsal require their exact database and environment marker',async()=>{
    let markerQuery='';
    const context={request:()=>({query:async(query:string)=>{markerQuery=query;return {recordset:[{identity:uuid}]};}})} as any;
    const production=createPortalDatabasePolicy(uuid,'production');
    assert.equal(await production.permits(context,row('MappedIn3DModels',1)),true);
    assert.match(markerQuery,/Environment=N'production'/);
    assert.equal(await production.permits(context,row('MappedIn3DModels',3)),false);
    assert.equal(await production.permits(context,row('MappedIn3DModels_STG',2)),false);
    assert.equal(await production.permits(fixture(null),row('MappedIn3DModels',1)),false);
    assert.equal(await production.permits(fixture('different'),row('MappedIn3DModels',1)),false);
    const rehearsal=createPortalDatabasePolicy(uuid,'rehearsal');
    assert.equal(await rehearsal.permits(context,row('MappedIn3DModels_PORTAL_REHEARSAL',3)),true);
    assert.match(markerQuery,/Environment=N'rehearsal'/);
    assert.equal(await rehearsal.permits(context,row('MappedIn3DModels_PORTAL_REHEARSAL',1)),false);
    assert.equal(await rehearsal.permits(context,row('MappedIn3DModels',1)),false);
    assert.throws(()=>createPortalDatabasePolicy(undefined,'production'));
});
