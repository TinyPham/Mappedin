import assert from 'node:assert/strict';
import test from 'node:test';
import {parseFixtureJob,prepareFixtureRows,recheckFixtureRow,fixtureAttemptFailure} from './providerFixtureJobs';
import {PortalError} from './model';
import {ReleaseError} from '../releases/manifest';
import type {ProviderProfile,ProviderService} from './providerRegistry';

const runId='00000000-0000-4000-8000-000000000002';
const serviceId='00000000-0000-4000-8000-000000000001';
const clock=new Date('2026-11-25T00:00:00Z');
const profile:ProviderProfile={key:'sandbox',name:'Sandbox',transport:'fixture',active:true,secretRef:null};
const drafts:ProviderService[]=[{id:serviceId,revision:1,value:{kind:'parking',active:true,names:{vi:'Parking'},
    placeIds:[],channels:['web'],resources:[{key:'floor-1',kind:'floor',label:'Floor 1',
        externalRef:{providerKey:'sandbox',code:'P1'}}],actions:[]}}];
const event={schemaVersion:1,eventId:'e1',resourceId:'P1',sequence:1,observedAt:clock.toISOString(),
    kind:'parking',data:{total:10,occupied:4,available:6}};

test('same fixture run can resume without a raw payload and submissions are bounded',()=>{
    assert.deepEqual(parseFixtureJob({runId}),{runId});
    const submission=parseFixtureJob({runId,mode:'snapshot',events:[event]});
    assert.equal(submission.runId,runId);
    assert.ok('submission' in submission);
    assert.deepEqual(submission.submission,{mode:'snapshot',events:[event]});
    assert.throws(()=>parseFixtureJob({mode:'snapshot',events:Array(101).fill(event)}));
    assert.throws(()=>parseFixtureJob({mode:'snapshot',events:['x'.repeat(65536)]}));
    assert.throws(()=>parseFixtureJob({runId:'invalid'}));
});

test('stores normalized rows and safe rejection IDs without retaining rejected payloads',()=>{
    const rows=prepareFixtureRows(profile,[event,{...event,eventId:'bad',unrecognized:'private-payload'}],drafts,clock);
    assert.equal(rows[0].eventId,'e1');
    assert.ok('event' in rows[0]);
    assert.equal(rows[0].event.resourceKey,'floor-1');
    assert.deepEqual(rows[1],{row:2,eventId:'bad',decision:'rejected',reason:'INVALID_INPUT'});
    assert.doesNotMatch(JSON.stringify(rows),/private-payload/);
});

test('retry pins the submitted mapping and accepts an unrelated draft edit',()=>{
    const [row]=prepareFixtureRows(profile,[event],drafts,clock);
    assert.ok('event' in row);
    assert.equal(recheckFixtureRow(profile,[{...drafts[0],revision:2}],row),undefined);
    const service=drafts[0].value;
    const reassigned=[{...drafts[0],value:{...service,resources:[
        {...service.resources[0],key:'new-floor'}
    ]}}];
    assert.equal(recheckFixtureRow(profile,reassigned,row),'MAPPING_PREVIEW_CHANGED');
    assert.equal(recheckFixtureRow({...profile,active:false},drafts,row),'FIXTURE_PROVIDER_REQUIRED');
});

test('temporary processing errors back off and terminal errors dead-letter without retaining details',()=>{
    assert.deepEqual(fixtureAttemptFailure(new Error('private detail'),1),{status:'retry',delayMs:250,errorCode:'FIXTURE_RETRY'});
    assert.deepEqual(fixtureAttemptFailure(new ReleaseError(409,'RELEASE_BUSY','busy'),3),
        {status:'retry',delayMs:1000,errorCode:'FIXTURE_RETRY'});
    assert.deepEqual(fixtureAttemptFailure(new Error('private detail'),4),
        {status:'dead-letter',delayMs:null,errorCode:'RETRY_LIMIT'});
    assert.deepEqual(fixtureAttemptFailure(new PortalError(409,'FIXTURE_PROVIDER_REQUIRED','disabled'),1),
        {status:'dead-letter',delayMs:null,errorCode:'FIXTURE_PROVIDER_REQUIRED'});
});
