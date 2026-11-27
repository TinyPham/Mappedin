import {createHmac,randomBytes} from 'node:crypto';
import {AvailabilityValidationError,type AvailabilityEvent} from './availability';
import {availabilityMaxAttempts,availabilityRetryDelay,consumeAvailabilityDelivery,verifyAvailabilityWebhook} from './availabilityTransport';
import {PortalError,id,invalid,object,snapshotDigest,text} from './model';
import {normalizeFixture,providerCapabilities,resolveProviderMapping,type ProviderProfile,type ProviderService} from './providerRegistry';

export const fixtureLeaseMs=60000;
export const fixtureMaxEvents=100;
export const fixtureMaxBytes=64*1024;
export type FixtureMode='events'|'snapshot';
export type FixtureTransport=
    {protocol:'webhook';scenario:'valid'|'tampered'|'stale'}|
    {protocol:'rabbitmq';scenario:'valid'|'retry-once'|'retry-limit'|'malformed'};
export type FixtureSubmission={mode:FixtureMode;events:unknown[];transport?:FixtureTransport};
export type FixtureOutcome={row:number;eventId:string|null;decision:string;reason?:string;missingSequences?:number};
type AcceptedRow={row:number;eventId:string;event:AvailabilityEvent;externalCode:string;mappingHash:string};
export type FixtureRow=AcceptedRow|FixtureOutcome;
export type FixtureStatus='queued'|'processing'|'retry'|'completed'|'dead-letter';

// A protocol exercise for the staging operator. No external endpoint or broker is used.
export async function runFixtureTransport<T>(transport:FixtureTransport,event:AvailabilityEvent,clock:Date,attempt:number,
    persist:()=>Promise<T>):Promise<T> {
    const raw=Buffer.from(JSON.stringify(event),'utf8');
    if(transport.protocol==='webhook') {
        const secret=randomBytes(32).toString('hex');
        const timestamp=String(Math.floor(clock.getTime()/1000)-(transport.scenario==='stale'?301:0));
        const signature='sha256='+createHmac('sha256',secret).update(`${timestamp}.`).update(raw).digest('hex');
        try {
            verifyAvailabilityWebhook({raw:transport.scenario==='tampered'?Buffer.concat([raw,Buffer.from(' ')]):raw,
                timestamp,signature,secret,now:clock.getTime()});
        } catch(error) {
            if(error instanceof AvailabilityValidationError) throw new PortalError(400,'WEBHOOK_FIXTURE_REJECTED','Chữ ký webhook giả lập bị từ chối.');
            throw error;
        }
        return persist();
    }
    let value:T, failure:unknown, acknowledged=false;
    const result=await consumeAvailabilityDelivery({raw:transport.scenario==='malformed'?Buffer.from('{'):raw,attempt,
        ack:async()=>{acknowledged=true;},retry:async()=>{},deadLetter:async()=>{}},async()=>{
        try {
            if(transport.scenario==='retry-limit'||transport.scenario==='retry-once'&&attempt===1)
                throw new Error('Simulated RabbitMQ delivery failure');
            value=await persist();
        } catch(error) {failure=error;throw error;}
    });
    if(result==='accepted'&&acknowledged) return value;
    if(failure) throw failure; // The durable queue owns backoff and terminal status.
    throw new PortalError(400,'AMQP_FIXTURE_INVALID_EVENT','Sự kiện RabbitMQ giả lập không hợp lệ.');
}

export function parseFixtureJob(raw:unknown):{runId?:string;submission?:FixtureSubmission} {
    const body=object(raw,['runId','mode','events','transport']);
    const runId=body.runId===undefined?undefined:id(body.runId);
    if(runId&&body.mode===undefined&&body.events===undefined&&body.transport===undefined) return {runId};
    const {mode,events}=body;
    if(mode!=='events'&&mode!=='snapshot') invalid('Chọn chế độ sự kiện hoặc bản chụp.');
    if(!Array.isArray(events)||!events.length||events.length>fixtureMaxEvents||Buffer.byteLength(JSON.stringify(events))>fixtureMaxBytes)
        invalid('Tối đa 100 sự kiện và 64 KiB mỗi lần.');
    if(body.transport!==undefined) {
        const {protocol,scenario}=object(body.transport,['protocol','scenario']);
        if(mode!=='events'||events.length!==1) invalid('Fixture giao thức yêu cầu đúng một sự kiện.');
        if(!((protocol==='webhook'&&['valid','tampered','stale'].includes(scenario))||
            (protocol==='rabbitmq'&&['valid','retry-once','retry-limit','malformed'].includes(scenario))))
            invalid('Kịch bản giao thức giả lập không hợp lệ.');
        return {runId,submission:{mode,events,transport:{protocol,scenario} as FixtureTransport}};
    }
    return {runId,submission:{mode,events}};
}

function rejectionCode(error:unknown) {
    if((error instanceof PortalError||error instanceof AvailabilityValidationError)&&[400,404,409].includes(error.status))
        return error.code;
    throw error;
}

function proposedEventId(raw:unknown) {
    const value=raw&&typeof raw==='object'&&'eventId' in raw?raw.eventId:null;
    return typeof value==='string'&&value.length>0&&value.length<=160&&!/[\s\u0000-\u001f\u007f]/u.test(value)?value:null;
}

export function prepareFixtureRows(profile:ProviderProfile,events:unknown[],drafts:ProviderService[],clock:Date):FixtureRow[] {
    return events.map((raw,index)=>{
        const row=index+1;
        try {
            const event=normalizeFixture(profile,raw,drafts,clock);
            const externalCode=text(object(raw).resourceId,160);
            const mappingHash=snapshotDigest({providerKey:profile.key,code:externalCode});
            return {row,eventId:event.eventId,event,externalCode,mappingHash};
        } catch(error) {
            return {row,eventId:proposedEventId(raw),decision:'rejected',reason:rejectionCode(error)};
        }
    });
}

export function recheckFixtureRow(profile:ProviderProfile,drafts:ProviderService[],{event,externalCode,mappingHash}:AcceptedRow) {
    if(!providerCapabilities(profile).fixtureIngest) return 'FIXTURE_PROVIDER_REQUIRED';
    try {
        const current=resolveProviderMapping(drafts,profile.key,event.kind,externalCode);
        if(current.serviceId!==event.serviceId||current.resourceKey!==event.resourceKey||current.mappingHash!==mappingHash)
            return 'MAPPING_PREVIEW_CHANGED';
    } catch(error) {
        return rejectionCode(error);
    }
}

export function fixtureAttemptFailure(error:unknown,attempt:number) {
    const code=error instanceof PortalError?error.code:null;
    if(['FIXTURE_PROVIDER_REQUIRED','NOT_FOUND','INVALID_FIXTURE_JOB','REST_PULL_INVALID_RESPONSE','REVISION_CHANGED','MAPPING_PREVIEW_CHANGED',
        'WEBHOOK_FIXTURE_REJECTED','AMQP_FIXTURE_INVALID_EVENT'].includes(code))
        return {status:'dead-letter' as const,delayMs:null,errorCode:code};
    if(attempt>=availabilityMaxAttempts) return {status:'dead-letter' as const,delayMs:null,errorCode:'RETRY_LIMIT'};
    const errorCode=code==='REST_PULL_TIMEOUT'||code==='REST_PULL_UNAVAILABLE'?code:'FIXTURE_RETRY';
    return {status:'retry' as const,delayMs:availabilityRetryDelay(attempt),errorCode};
}
