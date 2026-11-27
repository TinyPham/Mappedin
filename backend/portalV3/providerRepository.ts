import {randomUUID} from 'node:crypto';
import type sql from 'mssql';
import {stagingTransaction} from '../releases/manifestRepository';
import {decideAvailabilityEvent,projectAvailability,type AvailabilityEvent} from './availability';
import {PortalError,conflict,id,integer,invalid,missing,object,snapshotDigest,text} from './model';
import {validateService} from './services';
import {availabilityMaxAttempts} from './availabilityTransport';
import {fixtureAttemptFailure,fixtureLeaseMs,fixtureMaxBytes,fixtureMaxEvents,parseFixtureJob,prepareFixtureRows,recheckFixtureRow,runFixtureTransport,
    type FixtureMode,type FixtureOutcome,type FixtureRow,type FixtureStatus,type FixtureSubmission,type FixtureTransport} from './providerFixtureJobs';
import {fixtureHealth,providerCapabilities,validateProviderProfile,snapshotCoverage,
    type ProviderProfile,type ProviderService} from './providerRegistry';
import {pullRestFixture,restPullMappingDigest,restPullTargets,restSnapshotBytes,
    type RestPullCommand,type RestPullPayload} from './providerRestPull';

type Options={pool:sql.ConnectionPool;sql:typeof import('mssql');site:string};
type MappingInput={serviceId:string;resourceKey:string;providerKey:string;externalCode:string;expectedRevision:number};
type TransportFixturePayload={type:'transport-fixture-v1';transport:FixtureTransport;rows:FixtureRow[]};
type FixturePayload=FixtureRow[]|RestPullPayload|TransportFixturePayload;
type FixtureJob={
    RunId:string;ProviderKey:string;Mode:FixtureMode;Actor:string;LastActor:string;Status:FixtureStatus;AttemptCount:number;
    AvailableAt:Date|null;PayloadHash:string;EventsJson:string|null;ErrorCode:string|null;CanRetry:boolean;
    CreatedAt:Date;UpdatedAt:Date;
};
const jobSummaryColumns=`RunId,ProviderKey,Mode,Actor,LastActor,Status,AttemptCount,AvailableAt,ErrorCode,CreatedAt,UpdatedAt,
    CAST(CASE WHEN Status='queued' OR (Status IN ('processing','retry') AND AvailableAt<=SYSUTCDATETIME()) THEN 1 ELSE 0 END AS bit) AS CanRetry`;

function jobSummary(row:FixtureJob) {
    return {runId:row.RunId.toLowerCase(),providerKey:row.ProviderKey,mode:row.Mode,actor:row.Actor,lastActor:row.LastActor,
        status:row.Status,attemptCount:row.AttemptCount,availableAt:row.AvailableAt,errorCode:row.ErrorCode,
        canRetry:row.CanRetry,createdAt:row.CreatedAt,updatedAt:row.UpdatedAt};
}

function mappingInput(raw:unknown):MappingInput {
    const body=object(raw,['serviceId','resourceKey','providerKey','externalCode','expectedRevision']);
    return {serviceId:id(body.serviceId),resourceKey:text(body.resourceKey,160),providerKey:text(body.providerKey,160),
        externalCode:text(body.externalCode,160),expectedRevision:integer(body.expectedRevision,1,2147483646)};
}
export function createProviderRepository({pool,sql:types,site}:Options) {
    const txWork=<T>(work:(tx:sql.Transaction)=>Promise<T>,write=false)=>stagingTransaction(pool,types,true,work,write);
    const scoped=(tx:sql.Transaction)=>tx.request().input('site',types.NVarChar(50),site);
    async function drafts(tx:sql.Transaction):Promise<ProviderService[]> {
        const rows=(await scoped(tx).query(`SELECT EntityId,Revision,ValueJson FROM dbo.PortalV3Drafts WHERE SiteId=@site AND Kind='service';`)).recordset;
        return rows.map(row=>({id:String(row.EntityId).toLowerCase(),revision:row.Revision,value:JSON.parse(row.ValueJson)}));
    }
    async function profile(tx:sql.Transaction,key:string) {
        const [row]=(await scoped(tx).input('key',types.NVarChar(160),key).query(`SELECT Revision,ValueJson FROM dbo.PortalV3Providers
            WHERE SiteId=@site AND ProviderKey=@key;`)).recordset;
        if(!row) return missing('Không tìm thấy nguồn kết nối.');
        const value=validateProviderProfile(JSON.parse(row.ValueJson));
        if(value.key!==key) return missing('Không tìm thấy nguồn kết nối.');
        return {revision:row.Revision as number,value};
    }
    function fixtureOnly(value:ProviderProfile) {
        if(!providerCapabilities(value).fixtureIngest) conflict('FIXTURE_PROVIDER_REQUIRED','Cần nguồn giả lập đang hoạt động.');
    }
    async function mapping(tx:sql.Transaction,input:MappingInput) {
        const source=await profile(tx,input.providerKey);
        const services=await drafts(tx), service=services.find(row=>row.id===input.serviceId);
        if(!service) return missing('Không tìm thấy dịch vụ.');
        if(service.revision!==input.expectedRevision) conflict('REVISION_CHANGED','Bản nháp đã đổi. Tải lại trước khi lưu.');
        if(!service.value.active||!['parking','hotel'].includes(service.value.kind)) invalid('Dịch vụ phải đang hoạt động và hỗ trợ khả dụng.');
        const resource=service.value.resources.find(row=>row.key===input.resourceKey);
        if(!resource) return missing('Không tìm thấy tài nguyên.');
        if(/[\s\u0000-\u001f\u007f]/u.test(resource.key)) invalid('Mã tài nguyên không được có khoảng trắng.');
        if(services.some(row=>row.value.active&&row.value.kind===service.value.kind&&row.value.resources.some(item=>
            !(row.id===service.id&&item.key===resource.key)&&item.externalRef?.providerKey===input.providerKey&&
            item.externalRef.code===input.externalCode))) conflict('AMBIGUOUS_MAPPING','Mã nguồn đã gán cho tài nguyên khác.');
        const after={providerKey:input.providerKey,code:input.externalCode};
        const before=resource.externalRef??null;
        const value=validateService({...service.value,resources:service.value.resources.map(row=>row.key===resource.key?{...row,externalRef:after}:row)});
        const preview={serviceId:service.id,resourceKey:resource.key,revision:service.revision,before,after,
            digest:snapshotDigest({input,providerRevision:source.revision,before,service:service.value})};
        return {preview,value,previous:service.value};
    }
    async function recordReceipt(tx:sql.Transaction,providerKey:string,runId:string,mode:FixtureMode,actor:string,outcome:FixtureOutcome,event?:AvailabilityEvent) {
        await scoped(tx).input('provider',types.NVarChar(160),providerKey).input('run',types.UniqueIdentifier,runId)
            .input('row',types.Int,outcome.row).input('event',types.NVarChar(160),outcome.eventId)
            .input('version',types.Int,event?1:null).input('mode',types.VarChar(12),mode)
            .input('decision',types.VarChar(24),outcome.decision).input('reason',types.VarChar(64),outcome.reason??null)
            .input('missing',types.BigInt,outcome.missingSequences??null).input('observed',types.DateTime2,event?new Date(event.observedAt):null)
            .input('actor',types.NVarChar(200),actor).query(`INSERT dbo.PortalV3ProviderReceipts
            (SiteId,ProviderKey,RunId,RowNumber,EventId,SchemaVersion,Mode,Decision,Reason,MissingSequences,ObservedAt,Actor)
            VALUES(@site,@provider,@run,@row,@event,@version,@mode,@decision,@reason,@missing,@observed,@actor);`);
    }
    async function applyEvent(tx:sql.Transaction,event:AvailabilityEvent,mappingHash:string,row:number):Promise<FixtureOutcome> {
        const digest=snapshotDigest(event);
        const receipt=()=>scoped(tx).input('provider',types.NVarChar(160),event.providerId).input('event',types.NVarChar(160),event.eventId);
        const [received]=(await receipt().query(`SELECT ContentHash FROM dbo.PortalV3AvailabilityInbox WHERE SiteId=@site AND ProviderId=@provider AND EventId=@event;`)).recordset;
        const base={row,eventId:event.eventId};
        if(received&&received.ContentHash!==digest) return {...base,decision:'conflict',reason:'AVAILABILITY_EVENT_CONFLICT'};
        const period=event.kind==='hotel'?`${event.data.checkIn}/${event.data.checkOut}`:'';
        const state=()=>scoped(tx).input('id',types.UniqueIdentifier,event.serviceId).input('resource',types.NVarChar(160),event.resourceKey)
            .input('map',types.Char(64),mappingHash).input('period',types.VarChar(21),period);
        const where='SiteId=@site AND ServiceId=@id AND ResourceKey=@resource AND MappingHash=@map AND PeriodKey=@period';
        const [prior]=(await state().query(`SELECT EventJson FROM dbo.PortalV3AvailabilityState WHERE ${where};`)).recordset;
        if(received) return prior?{...base,decision:'duplicate'}:
            {...base,decision:'conflict',reason:'AVAILABILITY_MAPPING_CHANGED'};
        const decision=decideAvailabilityEvent(prior?JSON.parse(prior.EventJson):null,event);
        if(decision.decision==='conflict') return {...base,decision:'conflict',reason:'AVAILABILITY_EVENT_CONFLICT'};
        await receipt().input('digest',types.Char(64),digest).query(`INSERT dbo.PortalV3AvailabilityInbox(SiteId,ProviderId,EventId,ContentHash)
            VALUES(@site,@provider,@event,@digest);`);
        if(decision.accept) await state().input('json',types.NVarChar(types.MAX),JSON.stringify(event)).query(`
            IF EXISTS(SELECT 1 FROM dbo.PortalV3AvailabilityState WHERE ${where})
                UPDATE dbo.PortalV3AvailabilityState SET EventJson=@json WHERE ${where};
            ELSE INSERT dbo.PortalV3AvailabilityState(SiteId,ServiceId,ResourceKey,MappingHash,PeriodKey,EventJson)
                VALUES(@site,@id,@resource,@map,@period,@json);`);
        return {...base,decision:decision.decision,...(decision.decision==='gap'?{missingSequences:decision.missingSequences}:{}),
            ...(decision.decision==='out-of-order'?{reason:'AVAILABILITY_OUT_OF_ORDER'}:{})};
    }
    const byRun=(tx:sql.Transaction,runId:string)=>scoped(tx).input('run',types.UniqueIdentifier,runId);
    async function findJob(tx:sql.Transaction,runId:string) {
        const [row]=(await byRun(tx,runId).query(`SELECT ${jobSummaryColumns},PayloadHash,EventsJson FROM dbo.PortalV3ProviderFixtureJobs
            WHERE SiteId=@site AND RunId=@run;`)).recordset as FixtureJob[];
        return row;
    }
    async function enqueue(runId:string,providerKey:string,mode:FixtureMode,hash:string,actor:string,
        prepare:(tx:sql.Transaction)=>Promise<FixturePayload>) {
        await txWork(async tx=>{
            const existing=await findJob(tx,runId);
            if(existing) {
                if(existing.ProviderKey!==providerKey||existing.PayloadHash!==hash)
                    conflict('FIXTURE_RUN_CONFLICT','Mã lượt xử lý đã dùng cho dữ liệu khác.');
                return;
            }
            const payload=await prepare(tx);
            await byRun(tx,runId).input('provider',types.NVarChar(160),providerKey)
                .input('mode',types.VarChar(12),mode).input('actor',types.NVarChar(200),actor)
                .input('hash',types.Char(64),hash).input('events',types.NVarChar(types.MAX),JSON.stringify(payload)).query(`
                INSERT dbo.PortalV3ProviderFixtureJobs(SiteId,ProviderKey,RunId,Mode,Actor,LastActor,Status,AttemptCount,AvailableAt,PayloadHash,EventsJson)
                VALUES(@site,@provider,@run,@mode,@actor,@actor,'queued',0,SYSUTCDATETIME(),@hash,@events);`);
        },true);
    }
    async function prepareRestPull(tx:sql.Transaction,providerKey:string,input:RestPullCommand,clock:Date):Promise<RestPullPayload> {
        const source=await profile(tx,providerKey);
        if(source.revision!==input.expectedRevision) conflict('REVISION_CHANGED','Nguồn kết nối đã đổi. Tải lại trước khi tiếp tục.');
        fixtureOnly(source.value);
        const targets=restPullTargets(await drafts(tx),providerKey);
        if(!targets.length) conflict('AVAILABILITY_MAPPING_REQUIRED','Gán mapping cho nguồn giả lập trước.');
        if(targets.length>fixtureMaxEvents) invalid('Bản chụp REST hỗ trợ tối đa 100 tài nguyên.');
        const observedAt=clock.toISOString(),checkIn=observedAt.slice(0,10);
        const checkOut=new Date(clock.getTime()+86400000).toISOString().slice(0,10);
        const period=`${checkIn}/${checkOut}`;
        const mappingDigest=restPullMappingDigest(targets);
        const lookup=targets.map(({serviceId,resourceKey,mappingHash,kind,externalCode})=>({serviceId,resourceKey,mappingHash,
            kind,externalCode,periodKey:kind==='hotel'?period:''}));
        // Enqueue holds the staging write lock. Reserve across accepted state and durable, unfinished REST pulls.
        const previous=(await scoped(tx).input('targets',types.NVarChar(types.MAX),JSON.stringify(lookup))
            .input('provider',types.NVarChar(160),providerKey).input('mappingDigest',types.Char(64),mappingDigest).query(`
            SELECT target.serviceId AS ServiceId,target.resourceKey AS ResourceKey,COALESCE(reserved.LastSequence,0) AS LastSequence
            FROM OPENJSON(@targets) WITH(serviceId uniqueidentifier,resourceKey nvarchar(160),mappingHash char(64),
                kind varchar(12),externalCode nvarchar(160),periodKey varchar(21)) target
            OUTER APPLY (
                SELECT MAX(candidate.SequenceNumber) AS LastSequence FROM (
                    SELECT TRY_CONVERT(bigint,JSON_VALUE(availability.EventJson,'$.sequence')) AS SequenceNumber
                    FROM dbo.PortalV3AvailabilityState availability
                    WHERE availability.SiteId=@site AND availability.ServiceId=target.serviceId
                        AND availability.ResourceKey=target.resourceKey AND availability.MappingHash=target.mappingHash
                        AND availability.PeriodKey=target.periodKey
                    UNION ALL
                    SELECT pending.sequence
                    FROM dbo.PortalV3ProviderFixtureJobs jobs
                    CROSS APPLY OPENJSON(jobs.EventsJson,'$.events') WITH(
                        resourceId nvarchar(160),kind varchar(12),sequence bigint,
                        checkIn varchar(10) '$.data.checkIn',checkOut varchar(10) '$.data.checkOut') pending
                    WHERE jobs.SiteId=@site AND jobs.ProviderKey=@provider AND jobs.Status IN ('queued','processing','retry')
                        AND JSON_VALUE(jobs.EventsJson,'$.type')='rest-pull-v1'
                        AND JSON_VALUE(jobs.EventsJson,'$.mappingDigest')=@mappingDigest
                        AND pending.resourceId COLLATE Latin1_General_100_BIN2=target.externalCode COLLATE Latin1_General_100_BIN2
                        AND pending.kind=target.kind
                        AND CASE WHEN pending.kind='hotel' THEN CONCAT(pending.checkIn,'/',pending.checkOut) ELSE '' END=target.periodKey
                ) candidate
            ) reserved;`)).recordset;
        const sequences=new Map(previous.map(row=>[JSON.stringify([String(row.ServiceId).toLowerCase(),row.ResourceKey]),Number(row.LastSequence)]));
        const events=targets.map(({serviceId,resourceKey,kind,externalCode},index)=>{
            const sequence=(sequences.get(JSON.stringify([serviceId,resourceKey]))??0)+1;
            if(!Number.isSafeInteger(sequence)) conflict('REST_PULL_SEQUENCE_EXHAUSTED','Tài nguyên đã đạt giới hạn số thứ tự.');
            return {schemaVersion:1,eventId:`rest-${input.runId}-${index+1}`,resourceId:externalCode,sequence,observedAt,kind,
                data:kind==='parking'?{total:20,occupied:7,available:13}:{checkIn,checkOut,availableRooms:4}};
        });
        if(restSnapshotBytes(events).length>fixtureMaxBytes) invalid('Bản chụp REST hỗ trợ tối đa 64 KiB.');
        return {type:'rest-pull-v1',scenario:input.scenario,expectedRevision:input.expectedRevision,
            mappingDigest,events};
    }
    async function requireJob(tx:sql.Transaction,runId:string,providerKey:string) {
        const row=await findJob(tx,runId);
        return row?.ProviderKey===providerKey?row:missing('Không tìm thấy lượt nhận fixture.');
    }
    async function readJob(tx:sql.Transaction,job:FixtureJob) {
        const summary=jobSummary(job);
        if(job.Status!=='completed') return {...summary,outcomes:[],missingMappings:[]};
        const [result]=(await byRun(tx,job.RunId).query(`SELECT ResultJson FROM dbo.PortalV3ProviderRuns WHERE SiteId=@site AND RunId=@run;`)).recordset;
        const {outcomes,missingMappings}=JSON.parse(result.ResultJson) as {
            outcomes:FixtureOutcome[];missingMappings:ReturnType<typeof snapshotCoverage>;
        };
        return {...summary,outcomes,missingMappings};
    }
    async function claimJob(runId:string,providerKey:string,actor:string) {
        return txWork(async tx=>{
            const job=await requireJob(tx,runId,providerKey);
            if(!job.CanRetry) return {result:await readJob(tx,job)};
            if(job.AttemptCount>=availabilityMaxAttempts) {
                await byRun(tx,runId).input('actor',types.NVarChar(200),actor).query(`UPDATE dbo.PortalV3ProviderFixtureJobs
                    SET Status='dead-letter',AvailableAt=NULL,EventsJson=NULL,ErrorCode='RETRY_LIMIT',LastActor=@actor,UpdatedAt=SYSUTCDATETIME()
                    WHERE SiteId=@site AND RunId=@run;`);
                return {result:await readJob(tx,await requireJob(tx,runId,providerKey))};
            }
            await byRun(tx,runId).input('actor',types.NVarChar(200),actor).input('lease',types.Int,fixtureLeaseMs).query(`
                UPDATE dbo.PortalV3ProviderFixtureJobs SET Status='processing',AttemptCount=AttemptCount+1,
                    AvailableAt=DATEADD(millisecond,@lease,SYSUTCDATETIME()),LastActor=@actor,ErrorCode=NULL,UpdatedAt=SYSUTCDATETIME()
                WHERE SiteId=@site AND RunId=@run;`);
            return {attempt:job.AttemptCount+1,payloadJson:job.EventsJson};
        },true);
    }
    async function finishJob(tx:sql.Transaction,job:FixtureJob,actor:string,clock:Date,payload:FixtureRow[]|RestPullPayload,pulled?:FixtureSubmission) {
        const providerKey=job.ProviderKey,runId=job.RunId,mode=job.Mode;
        const source=await profile(tx,providerKey);
        fixtureOnly(source.value);
        const services=await drafts(tx);
        let rows:FixtureRow[];
        if(Array.isArray(payload)) rows=payload;
        else {
            if(source.revision!==payload.expectedRevision) conflict('REVISION_CHANGED','Nguồn kết nối đã đổi. Tải lại trước khi tiếp tục.');
            if(restPullMappingDigest(restPullTargets(services,providerKey))!==payload.mappingDigest)
                conflict('MAPPING_PREVIEW_CHANGED','Mapping đã đổi. Tải lại trước khi tiếp tục.');
            rows=prepareFixtureRows(source.value,pulled.events,services,clock);
        }
        const outcomes:FixtureOutcome[]=[],covered:(AvailabilityEvent&{externalCode:string})[]=[];
        for(const row of rows) {
            let outcome:FixtureOutcome,event:AvailabilityEvent|undefined;
            if('event' in row) {
                const reason=recheckFixtureRow(source.value,services,row);
                if(reason) outcome={row:row.row,eventId:row.eventId,decision:'rejected',reason};
                else {
                    event=row.event;
                    outcome=await applyEvent(tx,event,row.mappingHash,row.row);
                    if(['newer','gap','duplicate'].includes(outcome.decision)) covered.push({...event,externalCode:row.externalCode});
                }
            } else outcome=row;
            await recordReceipt(tx,providerKey,runId,mode,actor,outcome,event);
            outcomes.push(outcome);
        }
        const missingMappings=mode==='snapshot'?snapshotCoverage(services,providerKey,covered):[];
        await byRun(tx,runId).input('provider',types.NVarChar(160),providerKey)
            .input('mode',types.VarChar(12),mode).input('actor',types.NVarChar(200),actor)
            .input('json',types.NVarChar(types.MAX),JSON.stringify({outcomes,missingMappings,eventCount:outcomes.length})).query(`
            INSERT dbo.PortalV3ProviderRuns(SiteId,ProviderKey,RunId,Mode,Actor,ResultJson)
            VALUES(@site,@provider,@run,@mode,@actor,@json);
            UPDATE dbo.PortalV3ProviderFixtureJobs SET Status='completed',EventsJson=NULL,AvailableAt=NULL,UpdatedAt=SYSUTCDATETIME()
            WHERE SiteId=@site AND RunId=@run;`);
        return {...jobSummary(await requireJob(tx,runId,providerKey)),outcomes,missingMappings};
    }
    async function processJob(runId:string,providerKey:string,actor:string,clock:Date) {
        const claim=await claimJob(runId,providerKey,actor);
        if('result' in claim) return claim.result;
        const {attempt}=claim;
        try {
            const payload=JSON.parse(claim.payloadJson) as FixturePayload;
            if(!Array.isArray(payload)&&payload?.type!=='rest-pull-v1'&&payload?.type!=='transport-fixture-v1')
                throw new PortalError(500,'INVALID_FIXTURE_JOB','Dữ liệu lượt đối chiếu không hợp lệ.');
            // Keep loopback I/O outside the staging transaction. The lease fences late responses.
            const pulled=!Array.isArray(payload)&&payload.type==='rest-pull-v1'?await pullRestFixture(payload.scenario,payload.events,attempt):undefined;
            const transport=!Array.isArray(payload)&&payload.type==='transport-fixture-v1'?payload:undefined;
            const rows=!Array.isArray(payload)&&payload.type==='transport-fixture-v1'?payload.rows:payload;
            // A completed response is returned only after the batch and its receipts commit.
            const persist=()=>txWork(async tx=>{
                const job=await requireJob(tx,runId,providerKey);
                if(job.Status!=='processing'||job.AttemptCount!==attempt) return readJob(tx,job);
                return finishJob(tx,job,actor,clock,rows,pulled);
            },true);
            if(!transport) return await persist();
            const [row]=transport.rows;
            if(!row||!('event' in row)) throw new PortalError(500,'INVALID_FIXTURE_JOB','Sự kiện giao thức không hợp lệ.');
            return await runFixtureTransport(transport.transport,row.event,clock,attempt,async()=>{
                const result=await persist();
                if(result.status!=='completed') throw Error('Fixture lease changed');
                return result;
            });
        } catch(error) {
            const failure=fixtureAttemptFailure(error,attempt);
            return txWork(async tx=>{
                const job=await requireJob(tx,runId,providerKey);
                if(job.Status!=='processing'||job.AttemptCount!==attempt) return readJob(tx,job);
                await byRun(tx,runId).input('status',types.VarChar(16),failure.status)
                    .input('delay',types.Int,failure.delayMs).input('error',types.VarChar(64),failure.errorCode).query(`
                    UPDATE dbo.PortalV3ProviderFixtureJobs SET Status=@status,AvailableAt=DATEADD(millisecond,@delay,SYSUTCDATETIME()),
                        EventsJson=CASE WHEN @status='dead-letter' THEN NULL ELSE EventsJson END,ErrorCode=@error,UpdatedAt=SYSUTCDATETIME()
                    WHERE SiteId=@site AND RunId=@run;`);
                return readJob(tx,await requireJob(tx,runId,providerKey));
            },true);
        }
    }
    return {
        async previewMapping(raw:unknown) {
            return txWork(async tx=>(await mapping(tx,mappingInput(raw))).preview);
        },
        async applyMapping(raw:unknown,digest:unknown,actor:string) {
            const input=mappingInput(raw);
            return txWork(async tx=>{
                const {preview,value,previous}=await mapping(tx,input);
                if(preview.digest!==digest) conflict('MAPPING_PREVIEW_CHANGED','Xem trước lại thay đổi mapping.');
                const revision=preview.revision+1;
                await scoped(tx).input('id',types.UniqueIdentifier,input.serviceId).input('revision',types.Int,revision)
                    .input('json',types.NVarChar(types.MAX),JSON.stringify(value)).input('before',types.NVarChar(types.MAX),JSON.stringify(previous))
                    .input('actor',types.NVarChar(200),actor).query(`
                    UPDATE dbo.PortalV3Drafts SET Revision=@revision,ValueJson=@json,UpdatedBy=@actor,UpdatedAt=SYSUTCDATETIME()
                    WHERE SiteId=@site AND Kind='service' AND EntityId=@id;
                    INSERT dbo.PortalV3Audit(SiteId,Kind,EntityId,Action,Revision,Actor,BeforeJson,AfterJson)
                    VALUES(@site,'service',@id,'save',@revision,@actor,@before,@json);`);
                return {...preview,revision};
            },true);
        },
        async reconcile(providerKey:string,raw:unknown,actor:string,clock:Date) {
            const input=parseFixtureJob(raw),runId=input.runId??randomUUID();
            const {submission}=input;
            if(submission) await enqueue(runId,providerKey,submission.mode,snapshotDigest({providerKey,...submission}),actor,async tx=>{
                const source=(await profile(tx,providerKey)).value;
                fixtureOnly(source);
                const rows=prepareFixtureRows(source,submission.events,await drafts(tx),clock);
                if(!submission.transport) return rows;
                if(!('event' in rows[0])) invalid('Sự kiện giao thức phải có mapping và dữ liệu hợp lệ.');
                return {type:'transport-fixture-v1',transport:submission.transport,rows};
            });
            return processJob(runId,providerKey,actor,clock);
        },
        async restPull(providerKey:string,input:RestPullCommand,actor:string,clock:Date) {
            const {runId}=input;
            const hash=snapshotDigest({providerKey,restPull:input});
            await enqueue(runId,providerKey,'snapshot',hash,actor,tx=>prepareRestPull(tx,providerKey,input,clock));
            return processJob(runId,providerKey,actor,clock);
        },
        async overview(clock:Date) {
            return txWork(async tx=>{
                const profiles=(await scoped(tx).query(`SELECT Revision,ValueJson,UpdatedAt,UpdatedBy FROM dbo.PortalV3Providers
                    WHERE SiteId=@site ORDER BY ProviderKey;`)).recordset.map(row=>({revision:row.Revision,value:validateProviderProfile(JSON.parse(row.ValueJson)),
                    updatedAt:row.UpdatedAt,updatedBy:row.UpdatedBy}));
                const services=(await drafts(tx)).filter(row=>row.value.active&&['parking','hotel'].includes(row.value.kind));
                const states=(await scoped(tx).query(`SELECT ServiceId,ResourceKey,MappingHash,PeriodKey,EventJson FROM dbo.PortalV3AvailabilityState WHERE SiteId=@site;`)).recordset;
                const mappings=services.flatMap(service=>service.value.resources.map(resource=>{
                    const ref=resource.externalRef;
                    const observations=ref?states.filter(row=>String(row.ServiceId).toLowerCase()===service.id&&row.ResourceKey===resource.key&&
                        row.MappingHash===snapshotDigest(ref)).map(row=>{
                        const event=JSON.parse(row.EventJson) as AvailabilityEvent;
                        return {period:row.PeriodKey,kind:event.kind,sequence:event.sequence,observedAt:event.observedAt,
                            status:projectAvailability(event,clock,event.kind==='parking'?120000:900000).status};
                    }):[];
                    return {serviceId:service.id,revision:service.revision,serviceName:service.value.names.vi??service.id,
                        kind:service.value.kind,resourceKey:resource.key,resourceName:resource.label,
                        providerKey:ref?.providerKey??null,externalCode:ref?.code??null,observations};
                }));
                const receipts=(await scoped(tx).query(`SELECT TOP(100) ProviderKey,RunId,RowNumber,EventId,Mode,Decision,Reason,MissingSequences,ObservedAt,ReceivedAt
                    FROM dbo.PortalV3ProviderReceipts WHERE SiteId=@site ORDER BY ReceiptId DESC;`)).recordset;
                const summaries=(await scoped(tx).query(`SELECT ProviderKey,Decision,COUNT_BIG(*) AS Total,MAX(ReceivedAt) AS LastReceivedAt
                    FROM dbo.PortalV3ProviderReceipts WHERE SiteId=@site GROUP BY ProviderKey,Decision;`)).recordset;
                const runs=(await scoped(tx).query(`SELECT TOP(20) ProviderKey,RunId,Mode,CompletedAt,ResultJson FROM dbo.PortalV3ProviderRuns
                    WHERE SiteId=@site ORDER BY CompletedAt DESC,RunId;`)).recordset.map(({ResultJson,...row})=>{
                    const {missingMappings,eventCount}=JSON.parse(ResultJson);
                    return {...row,missingMappings,eventCount};
                });
                const jobs=(await scoped(tx).query(`SELECT TOP(100) ${jobSummaryColumns} FROM dbo.PortalV3ProviderFixtureJobs
                    WHERE SiteId=@site ORDER BY CASE WHEN Status IN ('queued','processing','retry') THEN 0 ELSE 1 END,UpdatedAt DESC,RunId;`))
                    .recordset.map(jobSummary);
                return {profiles:profiles.map(row=>{
                    const own=mappings.filter(mapping=>mapping.providerKey===row.value.key);
                    // Hotel periods age independently. Provider health reflects the latest observation per mapped resource.
                    const latest=own.flatMap(mapping=>mapping.observations.reduce<typeof mapping.observations>((result,observation)=>{
                        if(!result.length||observation.observedAt>result[0].observedAt) return [observation];
                        return result;
                    },[]));
                    const health=fixtureHealth(row.value,latest,clock.getTime());
                    return {...row,capabilities:providerCapabilities(row.value),health:health==='fresh'&&own.some(mapping=>!mapping.observations.length)?'partial':health,
                        receiptSummary:summaries.filter(item=>item.ProviderKey===row.value.key)};
                }),mappings,receipts,runs,jobs};
            });
        }
    };
}

