import assert from 'node:assert/strict';
import test from 'node:test';
import {
    createBookingIntent, handoffBookingIntent, expireBookingIntent, cancelBookingIntent, applyBookingOutcome,
    type BookingHandoffPolicy, type BookingIntentInput, type BookingOutcome,
} from './booking';

const scope = { siteId: 'test-site', channel: 'web', subjectId: 'test-subject' } as const;
const request: BookingIntentInput = { id: 'intent-1', scope, serviceId: 'parking', actionKey: 'reserve',
    idempotencyKey: 'click-1', expiresAt: 200 };
const url = 'https://sandbox.example.test/reserve?lang=vi';
const policy: BookingHandoffPolicy = { allowedOrigins: ['https://sandbox.example.test'], service: { id: 'parking', siteId: scope.siteId, value: {
    active: true, channels: ['web'], actions: [{ key: 'reserve', kind: 'external-booking', label: 'Mở trang đối tác', url }],
} } };
const confirmed: BookingOutcome = { intentId: request.id, eventId: 'confirmed-1', status: 'confirmed', observedAt: 130,
    reference: 'external-123' };
const make = () => createBookingIntent(request, policy, 100);

test('idempotently reuses the previous intent in the same scope and rejects key collisions', () => {
    const original = make();
    assert.equal(createBookingIntent({ ...request, id: 'new-id', expiresAt: 300 }, policy, 110, original), original);
    for (const overrides of [{ serviceId: 'different-service' }, { actionKey: 'another-action' }, { idempotencyKey: 'different-key' }]) {
        assert.throws(() => createBookingIntent({ ...request, ...overrides }, policy, 110, original), { code: 'BOOKING_IDEMPOTENCY_CONFLICT' });
    }
    assert.throws(() => createBookingIntent({ ...request, scope: { ...scope, subjectId: 'other' } }, policy, 110, original),
        { code: 'BOOKING_SCOPE_MISMATCH' });
    assert.throws(() => createBookingIntent({ ...request, expiresAt: 100 }, policy, 100), { code: 'INVALID_BOOKING' });
});

test('handoff requires a current published partner action and an exact allowed HTTPS origin', () => {
    const original = make();
    const { intent, url: href } = handoffBookingIntent(original, scope, policy, 110);
    assert.equal(href, url);
    assert.equal(intent.handoffAt, 110);
    assert.equal(intent.status, 'pending');
    assert.equal(intent.providerReference, undefined);
    assert.equal(original.handoffAt, undefined);
    assert.equal(handoffBookingIntent(intent, scope, policy, 125).intent, intent);

    for (const unsafe of ['http://sandbox.example.test/reserve', 'https://sandbox.example.test.evil.test/reserve',
        'https://sandbox.example.test@evil.test', 'https://@sandbox.example.test', 'https://sandbox.example.test:444/reserve']) {
        const invalidPolicy = { ...policy, service: { ...policy.service, value: { ...policy.service.value,
            actions: [{ ...policy.service.value.actions[0], url: unsafe }] } } };
        assert.throws(() => handoffBookingIntent(original, scope, invalidPolicy, 110), { code: 'BOOKING_HANDOFF_UNAVAILABLE' });
    }
    for (const patch of [{ active: false }, { channels: ['mobile'] as const }, { actions: [] },
        { actions: [{ ...policy.service.value.actions[0], kind: 'website' as const }] }]) {
        const invalidPolicy = { ...policy, service: { ...policy.service, value: { ...policy.service.value, ...patch } } };
        assert.throws(() => handoffBookingIntent(original, scope, invalidPolicy, 110), { code: 'BOOKING_HANDOFF_UNAVAILABLE' });
    }
    assert.throws(() => handoffBookingIntent(original, scope, { ...policy, service: { ...policy.service, siteId: 'other' } }, 110),
        { code: 'BOOKING_HANDOFF_UNAVAILABLE' });
});

test('timeouts remain pending until expiry and late delivery can reconcile an in-window outcome', () => {
    const original = make();
    const { intent } = handoffBookingIntent(original, scope, policy, 110);
    assert.equal(expireBookingIntent(intent, 199), intent);
    const expired = expireBookingIntent(intent, 200);
    assert.equal(expired.status, 'expired');
    assert.deepEqual(handoffBookingIntent(intent, scope, policy, 200), { intent: expired, url: null });
    assert.equal(applyBookingOutcome(expired, scope, { ...confirmed, observedAt: 200 }, 210), expired);
    const verified = applyBookingOutcome(expired, scope, confirmed, 210);
    assert.equal(verified.status, 'confirmed');
    assert.equal(verified.providerReference, 'external-123');
    assert.equal(verified.updatedAt, 210);
    assert.equal(applyBookingOutcome(verified, scope, confirmed, 211), verified);
    assert.equal(applyBookingOutcome(original, scope, confirmed, 150), original);
    assert.throws(() => applyBookingOutcome(intent, scope, { ...confirmed, reference: undefined }, 150), { code: 'INVALID_BOOKING' });
    const failed = applyBookingOutcome(intent, scope, { intentId: request.id, eventId: 'failed-1', status: 'failed', observedAt: 140 }, 150);
    assert.equal(failed.status, 'failed');
    assert.equal(applyBookingOutcome(failed, scope, confirmed, 151), failed);
});

test('scope and intent identity bind all actions, and confirmed cancellation requires an authoritative matching reference', () => {
    const original = make();
    const other = { ...scope, siteId: 'other-site' };
    assert.throws(() => handoffBookingIntent(original, other, policy, 110), { code: 'BOOKING_SCOPE_MISMATCH' });
    assert.throws(() => cancelBookingIntent(original, other, 110), { code: 'BOOKING_SCOPE_MISMATCH' });
    assert.throws(() => applyBookingOutcome(original, other, confirmed, 150), { code: 'BOOKING_SCOPE_MISMATCH' });
    assert.throws(() => applyBookingOutcome(original, scope, { ...confirmed, intentId: 'wrong' }, 150), { code: 'INVALID_BOOKING' });
    const { intent } = handoffBookingIntent(original, scope, policy, 110);
    const cancelled = cancelBookingIntent(intent, scope, 120);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelBookingIntent(cancelled, scope, 125), cancelled);
    assert.equal(applyBookingOutcome(cancelled, scope, confirmed, 150), cancelled);
    const verified = applyBookingOutcome(intent, scope, confirmed, 150);
    assert.throws(() => cancelBookingIntent(verified, scope, 160), { code: 'BOOKING_STATE_CONFLICT' });
    const outcome = { ...confirmed, eventId: 'cancel-1', status: 'cancelled', observedAt: 150 } as const;
    assert.equal(applyBookingOutcome(verified, scope, { ...outcome, observedAt: 120 }, 160), verified);
    assert.throws(() => applyBookingOutcome(verified, scope, { ...outcome, reference: 'wrong' }, 160), { code: 'BOOKING_STATE_CONFLICT' });
    assert.equal(applyBookingOutcome(verified, scope, outcome, 160).status, 'cancelled');
});
