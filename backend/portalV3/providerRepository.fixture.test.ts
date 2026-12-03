import assert from 'node:assert/strict';
import test from 'node:test';
import sql from 'mssql';
import {createProviderRepository} from './providerRepository';

const runId='00000000-0000-4000-8000-000000000002';
const serviceId='00000000-0000-4000-8000-000000000001';
const clock=new Date('2026-11-25T00:00:00Z');
const profile={key:'sandbox',name:'Sandbox',transport:'fixture',active:true,secretRef:null};
const service={kind:'parking',active:true,names:{vi:'Parking'},placeIds:[],channels:['web'],actions:[],resources:[
    {key:'floor-1',kind:'floor',label:'Floor 1',externalRef:{providerKey:'sandbox',code:'P1'}},
    {key:'floor-2',kind:'floor',label:'Floor 2',externalRef:{providerKey:'sandbox',code:'P2'}}
]};
const event={schemaVersion:1,eventId:'first',resourceId:'P1',sequence:1,observedAt:clock.toISOString(),
    kind:'parking',data:{total:10,occupied:4,available:6}};
const submission={runId,mode:'snapshot',events:[event,{...event,eventId:'second',sequence:3},{...event,eventId:'third',sequence:2}]};

function fixtureDatabase({enqueueClockRoundingMs=0} = {}) {
    let time=clock.getTime(),failAtRow=0;
    let profileRevision=1,profileValue=profile,serviceValue=service;
    let data={jobs:new Map<string,Record<string,any>>(),runs:new Map<string,string>(),
        inbox:new Map<string,string>(),states:new Map<string,string>(),receipts:[] as Record<string,unknown>[]};
    const pool={transaction() {
        const working=structuredClone(data);
        return {
            begin:async()=>{},rollback:async()=>{},commit:async()=>{data=working;},
            request() {
                const p:Record<string,any>={};
                return {
                    input(name:string,_type:unknown,value:unknown) {p[name]=value;return this;},
                    async query(query:string) {
                        const rows= (...recordset:unknown[])=>({recordset});
                        if(query.includes('SELECT DB_NAME()')) return rows({db:'MappedIn3DModels_STG',id:2,sourceId:1});
                        if(query.includes('sp_getapplock')) return rows({lockStatus:0});
                        assert.equal(p.site,'provider-test');
                        const job=working.jobs.get(p.run);
                        if(query.includes('PayloadHash,EventsJson FROM dbo.ProviderSyncJobs')) {
                            if(!job)return rows();
                            const queuedImmediately=query.includes("Status='queued' OR");
                            return rows({...job,CanRetry:(queuedImmediately&&job.Status==='queued')||
                                (job.AvailableAt!=null&&job.AvailableAt<=time)});
                        }
                        if(query.includes('FROM dbo.Providers')) return rows({Revision:profileRevision,ProfileJson:JSON.stringify(profileValue)});
                        if(query.includes('FROM dbo.ContentDrafts')) return rows({EntityId:serviceId,Revision:1,ContentJson:JSON.stringify(serviceValue)});
                        if(query.includes('OPENJSON(@targets)')) return rows(...JSON.parse(p.targets).flatMap(target=>{
                            const state=working.states.get(JSON.stringify([target.serviceId,target.resourceKey,target.mappingHash,target.periodKey]));
                            const pending=query.includes("OPENJSON(jobs.EventsJson,'$.events')")?[...working.jobs.values()].flatMap(job=>{
                                if(job.ProviderKey!==p.provider||!['queued','processing','retry'].includes(job.Status)) return [];
                                const payload=JSON.parse(job.EventsJson);
                                if(payload.type!=='rest-pull-v1'||payload.mappingDigest!==p.mappingDigest) return [];
                                return (payload.events??[]).filter(event=>event.resourceId===target.externalCode&&
                                    event.kind===target.kind&&(event.kind==='parking'?'':`${event.data.checkIn}/${event.data.checkOut}`)===target.periodKey)
                                    .map(event=>event.sequence);
                            }):[];
                            const last=Math.max(state?JSON.parse(state).sequence:0,...pending);
                            return [{ServiceId:target.serviceId,ResourceKey:target.resourceKey,LastSequence:last}];
                        }));
                        if(query.includes('SELECT ServiceId,ResourceKey,MappingHash,PeriodKey,EventJson')) return rows(...[...working.states].map(([key,EventJson])=>{
                            const [ServiceId,ResourceKey,MappingHash,PeriodKey]=JSON.parse(key);
                            return {ServiceId,ResourceKey,MappingHash,PeriodKey,EventJson};
                        }));
                        if(query.includes('SELECT TOP(100) ProviderKey,RunId,RowNumber')||query.includes('SELECT ProviderKey,Decision,COUNT_BIG')||
                            query.includes('SELECT TOP(20) ProviderKey,RunId,Mode,CompletedAt')||query.includes('SELECT TOP(100) RunId,ProviderKey,Mode'))
                            return rows();
                        if(query.includes('INSERT dbo.ProviderSyncJobs')) {
                            working.jobs.set(p.run,{RunId:p.run,ProviderKey:p.provider,Mode:p.mode,Actor:p.actor,LastActor:p.actor,
                                Status:'queued',AttemptCount:0,AvailableAt:time+enqueueClockRoundingMs,PayloadHash:p.hash,EventsJson:p.events,
                                CreatedAt:time,UpdatedAt:time,ErrorCode:null});
                            return rows();
                        }
                        if(query.includes("SET Status='processing'")) {
                            Object.assign(job,{Status:'processing',AttemptCount:job.AttemptCount+1,AvailableAt:time+p.lease,
                                ErrorCode:null,LastActor:p.actor});
                            return rows();
                        }
                        if(query.includes('SET Status=@status')) {
                            Object.assign(job,{Status:p.status,AvailableAt:p.delay==null?null:time+p.delay,
                                ErrorCode:p.error,EventsJson:p.status==='dead-letter'?null:job.EventsJson});
                            return rows();
                        }
                        if(query.includes("SET Status='dead-letter'")) {
                            Object.assign(job,{Status:'dead-letter',AvailableAt:null,ErrorCode:'RETRY_LIMIT',EventsJson:null,
                                LastActor:p.actor});
                            return rows();
                        }
                        if(query.includes('FROM dbo.ProviderSyncRuns')) return rows({ResultJson:working.runs.get(p.run)});
                        if(query.includes('INSERT dbo.ProviderSyncRuns')) {
                            working.runs.set(p.run,p.json);
                            Object.assign(job,{Status:'completed',EventsJson:null,AvailableAt:null});
                            return rows();
                        }
                        const inboxKey=JSON.stringify([p.provider,p.event]);
                        if(query.includes('SELECT ContentHash')) return working.inbox.has(inboxKey)?rows({ContentHash:working.inbox.get(inboxKey)}):rows();
                        if(query.includes('INSERT dbo.AvailabilityEvents')) {
                            assert.equal(working.inbox.has(inboxKey),false);
                            working.inbox.set(inboxKey,p.digest);
                            return rows();
                        }
                        const stateKey=JSON.stringify([p.id,p.resource,p.map,p.period]);
                        if(query.includes('SELECT EventJson')) return working.states.has(stateKey)?rows({EventJson:working.states.get(stateKey)}):rows();
                        if(query.includes('UPDATE dbo.ServiceAvailability')) {
                            working.states.set(stateKey,p.json);
                            return rows();
                        }
                        if(query.includes('INSERT dbo.ProviderEventReceipts')) {
                            if(failAtRow===p.row) throw new Error('simulated write failure');
                            working.receipts.push(p);
                            return rows();
                        }
                        throw new Error('Unexpected fixture query: '+query);
                    }
                };
            }
        };
    }};
    const connect=()=>createProviderRepository({pool:pool as unknown as sql.ConnectionPool,sql,site:'provider-test'});
    return {
        repo:connect(),connect,
        read:()=>data,advance:(ms:number)=>{time+=ms;},failOnReceipt:(row:number)=>{failAtRow=row;},
        updateProfile:(revision:number,changes:Partial<typeof profile>={})=>{
            profileRevision=revision;profileValue={...profile,...changes};
        },
        updateService:(value:typeof service)=>{serviceValue=value;}
    };
}

test('claims a newly queued job despite rounding of its stored database timestamp',async()=>{
    const fixture=fixtureDatabase({enqueueClockRoundingMs:1});
    const result=await fixture.repo.reconcile('sandbox',submission,'operator',clock);
    assert.equal(result.status,'completed');
    assert.equal(result.attemptCount,1);
});

test('signed webhook fixture commits once and deduplicates an event on redelivery',async()=>{
    const fixture=fixtureDatabase();
    const command={runId,mode:'events',events:[event],transport:{protocol:'webhook',scenario:'valid'}};
    const result=await fixture.repo.reconcile(profile.key,command,'operator',clock);
    assert.equal(result.status,'completed');
    assert.equal(result.outcomes[0].decision,'newer');
    assert.deepEqual(await fixture.connect().reconcile(profile.key,command,'operator',clock),result);
    const replay=await fixture.repo.reconcile(profile.key,{...command,runId:serviceId},'operator',clock);
    assert.equal(replay.outcomes[0].decision,'duplicate');
    assert.equal(fixture.read().inbox.size,1);
});

test('webhook fixtures with tampered or stale signatures never persist availability',async()=>{
    for(const scenario of ['tampered','stale']) {
        const fixture=fixtureDatabase();
        const result=await fixture.repo.reconcile(profile.key,{runId,mode:'events',events:[event],
            transport:{protocol:'webhook',scenario}},'operator',clock);
        assert.equal(result.status,'dead-letter');
        assert.equal(result.errorCode,'WEBHOOK_FIXTURE_REJECTED');
        assert.equal(fixture.read().inbox.size,0);
        assert.equal(fixture.read().receipts.length,0);
    }
});

test('RabbitMQ fixture redelivers after a transient failure and only completes after persistence',async()=>{
    const fixture=fixtureDatabase();
    const command={runId,mode:'events',events:[event],transport:{protocol:'rabbitmq',scenario:'retry-once'}};
    const first=await fixture.repo.reconcile(profile.key,command,'operator',clock);
    assert.equal(first.status,'retry');
    assert.equal(fixture.read().inbox.size,0);
    fixture.advance(250);
    fixture.failOnReceipt(1);
    const second=await fixture.connect().reconcile(profile.key,{runId},'operator',clock);
    assert.equal(second.status,'retry');
    assert.equal(fixture.read().inbox.size,0);
    fixture.advance(500);
    fixture.failOnReceipt(0);
    const third=await fixture.connect().reconcile(profile.key,{runId},'operator',clock);
    assert.equal(third.status,'completed');
    assert.equal(third.attemptCount,3);
    assert.equal(fixture.read().inbox.size,1);
    assert.equal(fixture.read().receipts.length,1);
});

test('RabbitMQ fixture reaches dead-letter without persisting after four failed deliveries',async()=>{
    const fixture=fixtureDatabase();
    const command={runId,mode:'events',events:[event],transport:{protocol:'rabbitmq',scenario:'retry-limit'}};
    let result=await fixture.repo.reconcile(profile.key,command,'operator',clock);
    for(const delay of [250,500,1000]) {
        assert.equal(result.status,'retry');
        fixture.advance(delay);
        result=await fixture.connect().reconcile(profile.key,{runId},'operator',clock);
    }
    assert.equal(result.status,'dead-letter');
    assert.equal(result.errorCode,'RETRY_LIMIT');
    assert.equal(result.attemptCount,4);
    assert.equal(fixture.read().inbox.size,0);
    assert.equal(fixture.read().jobs.get(runId).EventsJson,null);
});

test('RabbitMQ event redelivery with another run ID does not duplicate durable observations',async()=>{
    const fixture=fixtureDatabase();
    const command={runId,mode:'events',events:[event],transport:{protocol:'rabbitmq',scenario:'valid'}};
    const first=await fixture.repo.reconcile(profile.key,command,'operator',clock);
    assert.equal(first.outcomes[0].decision,'newer');
    const replay=await fixture.connect().reconcile(profile.key,{...command,runId:serviceId},'operator',clock);
    assert.equal(replay.status,'completed');
    assert.equal(replay.outcomes[0].decision,'duplicate');
    assert.equal(fixture.read().inbox.size,1);
});

test('rolls back a partial batch, then replays the durable run without duplicate writes',async()=>{
    const fixture=fixtureDatabase();
    fixture.failOnReceipt(2);
    const first=await fixture.repo.reconcile(profile.key,submission,'submitter',clock);
    assert.equal(first.status,'retry');
    assert.equal(first.attemptCount,1);
    assert.ok(fixture.read().jobs.get(runId).EventsJson);
    assert.equal(fixture.read().receipts.length,0);
    assert.equal(fixture.read().inbox.size,0);
    assert.equal(fixture.read().states.size,0);
    assert.equal(fixture.read().runs.size,0);
    const early=await fixture.repo.reconcile(profile.key,{runId},'retry-operator',clock);
    assert.equal(early.attemptCount,1);
    assert.equal(early.canRetry,false);
    fixture.advance(250);
    fixture.failOnReceipt(0);
    const result=await fixture.connect().reconcile(profile.key,{runId},'retry-operator',clock);
    assert.equal(result.status,'completed');
    assert.equal(result.attemptCount,2);
    assert.equal(result.actor,'submitter');
    assert.equal(result.lastActor,'retry-operator');
    assert.deepEqual(result.outcomes.map(row=>row.decision),['newer','gap','out-of-order']);
    assert.equal(result.outcomes[1].missingSequences,1);
    assert.deepEqual(result.missingMappings,[{serviceId,resourceKey:'floor-2',externalCode:'P2'}]);
    assert.equal(JSON.parse([...fixture.read().states.values()][0]).sequence,3);
    assert.equal(fixture.read().jobs.get(runId).EventsJson,null);
    assert.deepEqual(await fixture.repo.reconcile(profile.key,submission,'another-operator',clock),result);
    assert.equal(fixture.read().receipts.length,3);
    assert.equal(fixture.read().runs.size,1);
    await assert.rejects(fixture.repo.reconcile(profile.key,{...submission,events:[event]},'submitter',clock),
        {code:'FIXTURE_RUN_CONFLICT'});
    await assert.rejects(fixture.repo.reconcile('another-provider',{runId},'submitter',clock),{code:'NOT_FOUND'});
});

const pull={runId,expectedRevision:1,scenario:'snapshot'} as const;

test('REST pull writes a normalized snapshot using existing ordering and idempotency',async()=>{
    const fixture=fixtureDatabase();
    const initialRunId='00000000-0000-4000-8000-000000000003';
    await fixture.repo.reconcile(profile.key,{...submission,runId:initialRunId},'operator',clock);
    const result=await fixture.repo.restPull(profile.key,pull,'operator',new Date(clock.getTime()+1));
    assert.equal(result.mode,'snapshot');
    assert.equal(result.status,'completed');
    assert.deepEqual(result.missingMappings,[]);
    assert.deepEqual(result.outcomes.map(row=>row.decision),['newer','newer']);
    assert.deepEqual([...fixture.read().states.values()].map(state=>JSON.parse(state).sequence),[4,1]);
    assert.deepEqual(await fixture.connect().restPull(profile.key,pull,'operator',new Date()),result);
    assert.equal(fixture.read().receipts.length,5);
    await assert.rejects(fixture.repo.restPull(profile.key,{...pull,scenario:'timeout'},'operator',clock),{code:'FIXTURE_RUN_CONFLICT'});
    await assert.rejects(fixture.repo.reconcile(profile.key,submission,'operator',clock),{code:'FIXTURE_RUN_CONFLICT'});
});

test('an HTTP timeout retries by durable run ID using the original fixture snapshot',async()=>{
    const fixture=fixtureDatabase();
    const first=await fixture.repo.restPull(profile.key,{...pull,scenario:'timeout'},'operator',clock);
    assert.equal(first.status,'retry');
    assert.equal(first.errorCode,'REST_PULL_TIMEOUT');
    assert.equal(fixture.read().inbox.size,0);
    assert.equal((await fixture.connect().reconcile(profile.key,{runId},'operator',clock)).attemptCount,1);
    fixture.advance(250);
    const result=await fixture.connect().reconcile(profile.key,{runId},'retry-operator',new Date(clock.getTime()+250));
    assert.equal(result.status,'completed');
    assert.equal(result.attemptCount,2);
    assert.equal(result.lastActor,'retry-operator');
    assert.equal(fixture.read().jobs.get(runId).EventsJson,null);
    assert.equal(fixture.read().receipts.length,2);
    assert.ok([...fixture.read().states.values()].every(state=>JSON.parse(state).observedAt===clock.toISOString()));
});

test('a newer pull reserves distinct sequences while an earlier pull is waiting to retry',async()=>{
    const fixture=fixtureDatabase();
    await fixture.repo.restPull(profile.key,{...pull,scenario:'timeout'},'operator',clock);
    const newerRunId='00000000-0000-4000-8000-000000000003';
    const newer=await fixture.connect().restPull(profile.key,{...pull,runId:newerRunId},'operator',new Date(clock.getTime()+1));
    assert.deepEqual(newer.outcomes.map(row=>row.decision),['newer','newer']);
    assert.deepEqual([...fixture.read().states.values()].map(state=>JSON.parse(state).sequence),[2,2]);
    fixture.advance(250);
    const older=await fixture.connect().reconcile(profile.key,{runId},'retry-operator',new Date(clock.getTime()+250));
    assert.deepEqual(older.outcomes.map(row=>row.decision),['out-of-order','out-of-order']);
    assert.deepEqual([...fixture.read().states.values()].map(state=>JSON.parse(state).sequence),[2,2]);
});

test('a malformed HTTP snapshot is terminal without receipt or state writes',async()=>{
    const fixture=fixtureDatabase();
    const result=await fixture.repo.restPull(profile.key,{...pull,scenario:'malformed'},'operator',clock);
    assert.equal(result.status,'dead-letter');
    assert.equal(result.errorCode,'REST_PULL_INVALID_RESPONSE');
    assert.equal(fixture.read().jobs.get(runId).EventsJson,null);
    assert.equal(fixture.read().receipts.length,0);
    assert.equal(fixture.read().states.size,0);
});

test('REST pull requires an active fixture at the expected revision before creating a job',async()=>{
    const fixture=fixtureDatabase();
    fixture.updateProfile(2);
    await assert.rejects(fixture.repo.restPull(profile.key,pull,'operator',clock),{code:'REVISION_CHANGED'});
    fixture.updateProfile(1,{transport:'rest',secretRef:'fixture/placeholder'});
    await assert.rejects(fixture.repo.restPull(profile.key,pull,'operator',clock),{code:'FIXTURE_PROVIDER_REQUIRED'});
    fixture.updateProfile(1,{active:false});
    await assert.rejects(fixture.repo.restPull(profile.key,pull,'operator',clock),{code:'FIXTURE_PROVIDER_REQUIRED'});
    assert.equal(fixture.read().jobs.size,0);
});

test('REST pull requires a mapped snapshot within the resource limit',async()=>{
    const fixture=fixtureDatabase();
    fixture.updateService({...service,resources:[]});
    await assert.rejects(fixture.repo.restPull(profile.key,pull,'operator',clock),{code:'AVAILABILITY_MAPPING_REQUIRED'});
    fixture.updateService({...service,resources:Array.from({length:101},(_,index)=>({
        ...service.resources[0],key:`floor-${index}`,externalRef:{providerKey:profile.key,code:`P${index}`}
    }))});
    await assert.rejects(fixture.repo.restPull(profile.key,pull,'operator',clock),{code:'INVALID_INPUT'});
    assert.equal(fixture.read().jobs.size,0);
});

test('REST pulls advance only the matching hotel stay period',async()=>{
    const fixture=fixtureDatabase();
    fixture.updateService({...service,kind:'hotel',resources:[{...service.resources[0],key:'room',kind:'room-type'}]});
    const secondRunId='00000000-0000-4000-8000-000000000003';
    const thirdRunId='00000000-0000-4000-8000-000000000004';
    await fixture.repo.restPull(profile.key,pull,'operator',clock);
    await fixture.repo.restPull(profile.key,{...pull,runId:secondRunId},'operator',new Date(clock.getTime()+1));
    await fixture.repo.restPull(profile.key,{...pull,runId:thirdRunId},'operator',new Date(clock.getTime()+86400000));
    assert.deepEqual([...fixture.read().states.values()].map(raw=>{
        const state=JSON.parse(raw);
        return [state.data.checkIn,state.data.checkOut,state.sequence];
    }),[['2026-11-25','2026-11-26',2],['2026-11-26','2026-11-27',1]]);
    const overview=await fixture.repo.overview(new Date(clock.getTime()+86400000));
    assert.equal(overview.profiles[0].health,'fresh');
    assert.deepEqual(overview.mappings[0].observations.map(row=>row.status),['stale','fresh']);
});

test('REST pull retry never writes a snapshot to a reassigned mapping',async()=>{
    const fixture=fixtureDatabase();
    await fixture.repo.restPull(profile.key,{...pull,scenario:'timeout'},'operator',clock);
    fixture.updateService({...service,resources:[{...service.resources[0],key:'reassigned-floor'}]});
    fixture.advance(250);
    const result=await fixture.connect().reconcile(profile.key,{runId},'operator',clock);
    assert.equal(result.status,'dead-letter');
    assert.equal(result.errorCode,'MAPPING_PREVIEW_CHANGED');
    assert.equal(fixture.read().receipts.length,0);
});

test('caps repeat failures and discards the normalized job payload',async()=>{
    const fixture=fixtureDatabase();
    fixture.failOnReceipt(1);
    await fixture.repo.reconcile(profile.key,submission,'operator',clock);
    for(const delay of [250,500,1000]) {
        fixture.advance(delay);
        await fixture.repo.reconcile(profile.key,{runId},'operator',clock);
    }
    const result=await fixture.repo.reconcile(profile.key,{runId},'operator',clock);
    assert.equal(result.status,'dead-letter');
    assert.equal(result.errorCode,'RETRY_LIMIT');
    assert.equal(result.attemptCount,4);
    assert.equal(result.availableAt,null);
    assert.equal(fixture.read().jobs.get(runId).EventsJson,null);
    assert.equal(fixture.read().inbox.size,0);
    assert.equal(fixture.read().receipts.length,0);
});

test('an expired final processing lease becomes terminal without replaying the batch',async()=>{
    const fixture=fixtureDatabase();
    fixture.failOnReceipt(1);
    await fixture.repo.reconcile(profile.key,submission,'operator',clock);
    const job=fixture.read().jobs.get(runId);
    Object.assign(job,{Status:'processing',AttemptCount:4,AvailableAt:clock.getTime()+60000});
    const leased=await fixture.connect().reconcile(profile.key,{runId},'recovery-operator',clock);
    assert.equal(leased.status,'processing');
    assert.equal(leased.attemptCount,4);
    fixture.advance(60000);
    const recovered=await fixture.connect().reconcile(profile.key,{runId},'recovery-operator',clock);
    assert.equal(recovered.status,'dead-letter');
    assert.equal(recovered.errorCode,'RETRY_LIMIT');
    assert.equal(recovered.lastActor,'recovery-operator');
    assert.equal(fixture.read().jobs.get(runId).EventsJson,null);
    assert.equal(fixture.read().receipts.length,0);
});
