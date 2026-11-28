import assert from 'node:assert/strict';
import test from 'node:test';
import { createPortalV3Client } from '../../src/portalV3/publicClient.js';
import * as tracking from '../../src/portalV3/bookingTracking.js';

const releaseId = '84e80876-3858-4c0e-8fbd-ca2ebe179760';
const intentId = '17b3a0ff-7cd4-4467-bc44-5aa5cf6e3ad9';
const action = { serviceId: '30a28494-3534-4792-95cc-dfee43c8f4e2', actionKey: 'official-booking' };
const handoff = 'https://airport-hotel.test/reservations';

function fixture(channel = 'web') {
    const requests = [];
    const entries = new Map();
    const storage = { getItem: key => entries.get(key), setItem: (key, value) => entries.set(key, value),
        removeItem: key => entries.delete(key) };
    const intent = { id: intentId, ...action, status: 'pending', handoffAt: '2026-11-26T02:00:00.000Z',
        expiresAt: '2026-11-26T02:30:00.000Z' };
    const client = createPortalV3Client({ site: 'ltia', channel, fetchImpl: async (url, options) => {
        const headers = new Headers(options.headers);
        const request = { url, method: options.method, session: headers.get('X-Booking-Session'),
            body: options.body && JSON.parse(options.body), credentials: options.credentials, cache: options.cache };
        requests.push(request);
        assert.match(request.session, /^[a-f0-9]{64}$/);
        assert.equal(options.credentials, 'omit');
        assert.equal(options.cache, 'no-store');
        if (request.url.endsWith('/bookings')) {
            if (requests.length === 1) throw new TypeError('Connection lost after the request');
            return Response.json({ intent, url: intent.status === 'pending' ? handoff : null });
        }
        assert.equal(request.url, `/api/v1/sites/ltia/channels/${channel}/bookings/${intentId}${request.method === 'POST' ? '/cancel' : ''}`);
        if (request.method === 'POST' && intent.status === 'confirmed') {
            return Response.json({ code: 'BOOKING_STATE_CONFLICT', error: 'Partner cancellation required' }, { status: 409 });
        }
        if (request.method === 'POST' && intent.status === 'pending') intent.status = 'cancelled';
        return Response.json({ intent });
    } });
    const connect = () => tracking.createBookingTracker({ client, site: 'ltia', channel, storage }).forAction(action);
    return { connect, intent, requests, entries };
}

test('deduplicates a double click, recovers a lost response after reload and refreshes a late confirmation', async () => {
    const { connect, intent, requests, entries } = fixture();
    const initial = connect();
    const first = initial.start(releaseId);
    assert.equal(initial.start(releaseId), first);
    await assert.rejects(first, /Connection lost/);
    const resumed = connect();
    assert.equal((await resumed.start(releaseId)).url, handoff);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1]);
    assert.ok(!JSON.stringify([...entries]).includes(handoff));
    const reloaded = connect();
    assert.equal(reloaded.hasIntent(), true);
    intent.status = 'confirmed';
    const result = await reloaded.refresh();
    assert.equal(result.intent.status, 'confirmed');
    assert.equal(result.url, null);
    assert.equal(requests[2].method, 'GET');
    assert.equal(requests[2].session, requests[0].session);
});

test('surfaces confirmed-cancellation conflicts and reports expiry from the cancel response', async () => {
    const { connect, intent, requests } = fixture();
    const actionTracker = connect();
    await assert.rejects(actionTracker.start(releaseId));
    await actionTracker.start(releaseId);
    intent.status = 'confirmed';
    await assert.rejects(actionTracker.cancel(), { code: 'BOOKING_STATE_CONFLICT' });
    assert.equal((await actionTracker.refresh()).intent.status, 'confirmed');
    assert.equal(requests[2].method, 'POST');
    assert.deepEqual(requests[2].body, {});

    const pending = fixture();
    const expired = pending.connect();
    await assert.rejects(expired.start(releaseId));
    await expired.start(releaseId);
    pending.intent.status = 'expired';
    assert.deepEqual(await expired.cancel(), { intent: pending.intent, url: null });
});

test('keeps kiosk tracking in memory and scopes visitor tracking to the published action', async () => {
    const kiosk = fixture('kiosk');
    const kioskTracker = kiosk.connect();
    await assert.rejects(kioskTracker.start(releaseId));
    await kioskTracker.start(releaseId);
    assert.equal(kioskTracker.hasIntent(), true);
    assert.equal(kiosk.entries.size, 0);
    assert.equal(kiosk.connect().hasIntent(), false);

    const visitor = fixture();
    const actionTracker = visitor.connect();
    await assert.rejects(actionTracker.start(releaseId));
    await actionTracker.start(releaseId);
    assert.equal((await visitor.connect().cancel()).intent.status, 'cancelled');
});

test('rejects malformed or mismatched booked intents and unsafe returned handoff URLs', async () => {
    const booking = { id: intentId, ...action, status: 'pending', expiresAt: '2026-11-26T02:30:00Z', handoffAt: null };
    for (const result of [{ intent: { ...booking, status: 'paid' }, url: null },
        { intent: { ...booking, serviceId: intentId }, url: handoff }, { intent: booking, url: 'http://partner.test/book' },
        { intent: booking, url: 'https://airport-hotel.test@other.test/book' }, { intent: { ...booking, status: 'confirmed' }, url: handoff }]) {
        const client = createPortalV3Client({ site: 'ltia', channel: 'web', fetchImpl: async () => Response.json(result) });
        await assert.rejects(client.startBooking({ ...action, releaseId, idempotencyKey: intentId }, 'a'.repeat(64)),
            { code: 'INVALID_RESPONSE' });
    }
});
