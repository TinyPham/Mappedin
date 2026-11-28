import assert from 'node:assert/strict';
import test from 'node:test';
import {createBookingIntent,handoffBookingIntent,type BookingIntentInput,type BookingHandoffPolicy} from './booking';
import {applyFixtureOutcome,bookingPublicView,parseFixtureOutcome} from './bookingFixtures';

const scope={siteId:'default',channel:'web',subjectId:'a'.repeat(64)} as const;
const input:BookingIntentInput={id:'00000000-0000-4000-8000-000000000001',scope,serviceId:'parking',actionKey:'reserve',idempotencyKey:'key',expiresAt:200};
const policy:BookingHandoffPolicy={allowedOrigins:['https://example.test'],service:{id:'parking',siteId:'default',value:{active:true,channels:['web'],actions:[{key:'reserve',kind:'external-booking',label:'Reserve',url:'https://example.test/reserve'}]}}};
const intent=()=>handoffBookingIntent(createBookingIntent(input,policy,100),scope,policy,110).intent;
const eventId='00000000-0000-4000-8000-000000000002';
const event=(scenario:string,observedAt=130)=>parseFixtureOutcome({eventId,scenario,observedAt});

test('fixture timeout remains pending and late in-window confirmation reconciles expiry',()=>{
    const pending=intent();
    assert.equal(pending.fixture,true);
    assert.equal(applyFixtureOutcome(pending,event('timeout'),150).status,'pending');
    const expired=applyFixtureOutcome(pending,event('timeout'),210);
    assert.equal(expired.status,'expired');
    const confirmed=applyFixtureOutcome(expired,event('confirmed'),220);
    assert.equal(confirmed.status,'confirmed');
    assert.equal(applyFixtureOutcome(confirmed,{...event('cancelled',225),eventId:'00000000-0000-4000-8000-000000000003'},230).status,'cancelled');
    assert.equal(applyFixtureOutcome(expired,event('confirmed',200),220).status,'expired');
    assert.equal(applyFixtureOutcome(pending,event('failed'),150).status,'failed');
});
test('fixture events reject nonfixture intents, future timestamps and arbitrary fields',()=>{
    assert.throws(()=>applyFixtureOutcome({...intent(),fixture:undefined},event('confirmed'),150),{code:'BOOKING_FIXTURE_REQUIRED'});
    assert.throws(()=>applyFixtureOutcome(intent(),event('timeout',160),150),{code:'INVALID_BOOKING'});
    assert.throws(()=>parseFixtureOutcome({eventId,scenario:'confirmed',observedAt:130,reference:'card'}));
    const view=bookingPublicView(intent());
    assert.equal('scope' in view,false);
    assert.equal('fixture' in view,false);
    assert.equal('idempotencyKey' in view,false);
});
