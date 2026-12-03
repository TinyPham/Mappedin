import {createHmac,timingSafeEqual} from 'node:crypto';
import {AvailabilityValidationError,validateAvailabilityEvent,type AvailabilityEvent} from './availability';

const bytesLimit=64*1024;
function parse(raw:Buffer):AvailabilityEvent {
    if(!Buffer.isBuffer(raw)||!raw.length||raw.length>bytesLimit) throw new AvailabilityValidationError('Kích thước sự kiện không hợp lệ.');
    let body:unknown;
    try {body=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));}
    catch {throw new AvailabilityValidationError('Sự kiện phải có JSON UTF-8 hợp lệ.');}
    return validateAvailabilityEvent(body);
}

export function verifyAvailabilityWebhook({raw,timestamp,signature,secret,now}: {
    raw:Buffer;timestamp:string;signature:string;secret:string;now:number;
}) {
    if(!Buffer.isBuffer(raw)||raw.length>bytesLimit||Buffer.byteLength(secret??'')<32||
        !/^\d{10}$/.test(timestamp)||!/^sha256=[\da-f]{64}$/.test(signature)||
        !Number.isFinite(now)||Math.abs(Number(timestamp)*1000-now)>300000)
        throw new AvailabilityValidationError('Chữ ký hoặc thời điểm sự kiện không hợp lệ.');
    const expected=createHmac('sha256',secret).update(`${timestamp}.`).update(raw).digest();
    if(!timingSafeEqual(Buffer.from(signature.slice(7),'hex'),expected))
        throw new AvailabilityValidationError('Chữ ký sự kiện không hợp lệ.');
    return parse(raw);
}

type Delivery={raw:Buffer;attempt:number;ack:()=>Promise<void>;retry:(delayMs:number)=>Promise<void>;
    deadLetter:(reason:string)=>Promise<void>};

export const availabilityMaxAttempts=4;
export function availabilityRetryDelay(attempt:number) {
    return 250*2**(attempt-1);
}

export async function consumeAvailabilityDelivery(delivery:Delivery,persist:(event:AvailabilityEvent)=>Promise<unknown>) {
    if(!Number.isInteger(delivery.attempt)||delivery.attempt<1||delivery.attempt>100) throw Error('Invalid delivery attempt');
    let event:AvailabilityEvent;
    try {event=parse(delivery.raw);}
    catch {await delivery.deadLetter('INVALID_EVENT');return 'dead-letter';}
    try {await persist(event);}
    catch(error) {
        const status=(error as {status?:number})?.status;
        if(typeof status==='number'&&status>=400&&status<500&&status!==408&&status!==429) {
            await delivery.deadLetter('REJECTED_EVENT');return 'dead-letter';
        }
        if(delivery.attempt>=availabilityMaxAttempts){await delivery.deadLetter('RETRY_LIMIT');return 'dead-letter';}
        await delivery.retry(availabilityRetryDelay(delivery.attempt));return 'retry';
    }
    await delivery.ack();
    return 'accepted';
}
