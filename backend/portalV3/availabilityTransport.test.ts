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

test('delivery classifies transient and permanent errors and enforces retry limit',async()=>{
    for (const [status,attempt,expected] of [[408,1,'retry:250'],[429,2,'retry:500'],[503,3,'retry:1000'],
        [503,4,'dead:RETRY_LIMIT'],[400,1,'dead:REJECTED_EVENT']] as const) {
        const calls:string[]=[];
        await consumeAvailabilityDelivery({raw,attempt,ack:async()=>{calls.push('ack');},
            retry:async ms=>{calls.push('retry:'+ms);},deadLetter:async reason=>{calls.push('dead:'+reason);}},
            async()=>{throw Object.assign(Error('fixture'),{status});});
        assert.deepEqual(calls,[expected]);
    }
});

test('ack and retry/dead-letter handoff failures propagate, allowing safe redelivery',async()=>{
    const events=new Set<string>();
    const calls:string[]=[];
    const delivery={raw,attempt:1,ack:async()=>{calls.push('ack');},retry:async()=>{throw Error('retry disconnected');},
        deadLetter:async()=>{throw Error('dead-letter disconnected');}};
    const persist=async value=>{events.add(value.eventId);};
    await assert.rejects(consumeAvailabilityDelivery({...delivery,ack:async()=>{throw Error('ack disconnected');}},persist),/ack disconnected/);
    assert.equal(events.size,1);
    assert.equal(await consumeAvailabilityDelivery(delivery,persist),'accepted');
    assert.equal(events.size,1);
    await assert.rejects(consumeAvailabilityDelivery(delivery,async()=>{throw Error('temporary');}),/retry disconnected/);
    await assert.rejects(consumeAvailabilityDelivery({...delivery,raw:Buffer.alloc(65537)},persist),/dead-letter disconnected/);
    await assert.rejects(consumeAvailabilityDelivery({...delivery,attempt:0},persist),/Invalid delivery attempt/);
    assert.deepEqual(calls,['ack']);
});
