import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import test from 'node:test';
import {verifyAvailabilityWebhook,consumeAvailabilityDelivery} from './availabilityTransport';

const now=Date.parse('2026-11-25T00:00:00Z');
const event={providerId:'fixture',eventId:'observation-1',serviceId:'service-1',resourceKey:'floor-1',
    sequence:1,observedAt:new Date(now).toISOString(),kind:'parking',data:{total:20,occupied:7,available:13}};
const raw=Buffer.from(JSON.stringify(event));

test('verifies exact signed bytes and rejects stale timestamps or altered bodies',()=>{
    const secret='fixture-key-32-bytes-0000000000000';
    const timestamp=String(now/1000);
    const signature='sha256='+createHmac('sha256',secret).update(timestamp+'.').update(raw).digest('hex');
    assert.deepEqual(verifyAvailabilityWebhook({raw,timestamp,signature,secret,now}),event);
    assert.throws(()=>verifyAvailabilityWebhook({raw:Buffer.concat([raw,Buffer.from(' ')]),timestamp,signature,secret,now}));
    assert.throws(()=>verifyAvailabilityWebhook({raw,timestamp,signature,secret,now:now+301000}));
});

test('acks after persistence, retries temporary failures and dead-letters malformed messages',async()=>{
    const calls:string[]=[];
    const delivery={raw,attempt:1,ack:async()=>{calls.push('ack');},retry:async ms=>{calls.push(`retry:${ms}`);},
        deadLetter:async reason=>{calls.push(`dead:${reason}`);}};
    await consumeAvailabilityDelivery(delivery,async()=>{calls.push('persist');});
    await consumeAvailabilityDelivery(delivery,async()=>{throw Error('temporary');});
    await consumeAvailabilityDelivery({...delivery,raw:Buffer.from('{}')},async()=>{throw Error('should not run');});
    assert.deepEqual(calls,['persist','ack','retry:250','dead:INVALID_EVENT']);
});
