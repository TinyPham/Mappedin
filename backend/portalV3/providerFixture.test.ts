import assert from 'node:assert/strict';
import test from 'node:test';
import {normalizeFixture, resolveProviderMapping, providerCapabilities, fixtureHealth, snapshotCoverage} from './providerRegistry';
import type {Service} from './services';

const serviceId='00000000-0000-4000-8000-000000000001';
const service={kind:'parking',active:true,names:{vi:'Parking'},placeIds:[],actions:[],channels:['web'],resources:[
    {key:'floor-1',kind:'floor',label:'Floor 1',externalRef:{providerKey:'fixture',code:'EXT-1'}}
]} as Service;
const drafts=[{id:serviceId,revision:1,value:service}];
const raw={schemaVersion:1,eventId:'e1',resourceId:'EXT-1',sequence:1,observedAt:'2026-11-25T00:00:00Z',
    kind:'parking',data:{total:10,occupied:4,available:6}};
const profile={key:'fixture',name:'Fixture',transport:'fixture',secretRef:null,active:true} as const;

test('external resource maps to canonical availability without accepting internal identifiers',()=>{
    const event=normalizeFixture(profile,raw,drafts,new Date('2026-11-25T00:00:00Z'));
    assert.equal(event.serviceId,serviceId);
    assert.equal(event.resourceKey,'floor-1');
    assert.equal(event.providerId,'fixture');
    assert.throws(()=>normalizeFixture(profile,{...raw,serviceId},drafts,new Date(raw.observedAt)));
    assert.throws(()=>normalizeFixture(profile,{...raw,schemaVersion:2},drafts,new Date(raw.observedAt)));
    assert.throws(()=>normalizeFixture(profile,{...raw,data:{total:10,occupied:5,available:6}},drafts,new Date(raw.observedAt)));
    assert.throws(()=>normalizeFixture(profile,raw,drafts,new Date('2026-11-24T23:59:00Z')));
});

test('rejects missing and ambiguous mappings, inactive and real providers',()=>{
    assert.throws(()=>resolveProviderMapping(drafts,'fixture','parking','missing'));
    assert.throws(()=>resolveProviderMapping([...drafts,{...drafts[0],id:'00000000-0000-4000-8000-000000000002'}],'fixture','parking','EXT-1'));
    assert.throws(()=>normalizeFixture({...profile,active:false},raw,drafts,new Date(raw.observedAt)));
    assert.throws(()=>normalizeFixture({...profile,transport:'rest',secretRef:'path/key'},raw,drafts,new Date(raw.observedAt)));
});

test('capabilities never claim a real connection and health ages independently of receipts',()=>{
    assert.equal(providerCapabilities(profile).fixtureIngest,true);
    assert.equal(providerCapabilities({...profile,transport:'rabbitmq',secretRef:'queue/key'}).fixtureIngest,false);
    assert.equal(fixtureHealth(profile,[],Date.parse(raw.observedAt)),'unknown');
    assert.equal(fixtureHealth(profile,[{observedAt:raw.observedAt,kind:'parking'}],Date.parse(raw.observedAt)+120001),'stale');
    assert.equal(fixtureHealth(profile,[{observedAt:raw.observedAt,kind:'parking'}],Date.parse(raw.observedAt)+120000),'fresh');
});


test('snapshot coverage reports unobserved mappings without clearing last known state',()=>{
    const event=normalizeFixture(profile,raw,drafts,new Date(raw.observedAt));
    const expanded=[{...drafts[0],value:{...service,resources:[...service.resources,
        {key:'floor-2',kind:'floor' as const,label:'Floor 2',externalRef:{providerKey:'fixture',code:'EXT-2'}}]}}];
    assert.deepEqual(snapshotCoverage(expanded,'fixture',[{...event,externalCode:raw.resourceId}]),[
        {serviceId,resourceKey:'floor-2',externalCode:'EXT-2'}
    ]);
});
