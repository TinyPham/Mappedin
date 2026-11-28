import assert from 'node:assert/strict';
import test from 'node:test';
import { aggregateParking, decideAvailabilityEvent, projectAvailability, projectParkingAvailability, validateAvailabilityEvent,
    type ParkingAvailabilityEvent } from './availability';

const firstTime = '2026-11-25T08:00:00.000Z';
const secondTime = '2026-11-25T08:01:00.000Z';
const now = Date.parse(secondTime);
const rawParking = {
    providerId: 'garage-feed', eventId: 'event-1', serviceId: 'garage', resourceKey: 'building', sequence: 1,
    observedAt: firstTime, kind: 'parking', data: { total: 50, occupied: 30, available: 20 }
};
const rawHotel = {
    ...rawParking, kind: 'hotel', serviceId: 'hotel', resourceKey: 'room-type',
    data: { checkIn: '2026-11-25', checkOut: '2026-11-26', availableRooms: 3, rateMinor: 250000, currency: 'VND' }
};
const invalid = { status: 400, code: 'INVALID_AVAILABILITY_EVENT' };

function parking(overrides: Partial<ParkingAvailabilityEvent> = {}): ParkingAvailabilityEvent {
    const event = validateAvailabilityEvent({ ...rawParking, ...overrides });
    if (event.kind !== 'parking') throw new Error('Fixture must be parking');
    return event;
}

test('validates and normalizes the event envelope and exact bounded parking counts', () => {
    assert.deepEqual(parking({ sequence: 0, observedAt: '2026-11-25T15:00:00+07:00' }),
        { ...rawParking, sequence: 0 });
    assert.deepEqual(parking({ data: { total: 0, occupied: 0, available: 0 } }).data, { total: 0, occupied: 0, available: 0 });
    for (const changes of [{ providerId: 'a b' }, { eventId: '' }, { serviceId: 'a'.repeat(161) }, { resourceKey: 50 },
        { observedAt: '2026-02-29T00:00Z' }, { observedAt: '2026-11-25T08:00' }, { sequence: -1 },
        { sequence: Number.MAX_SAFE_INTEGER + 1 }, { kind: 'shuttle' }, { token: 'opaque' },
        { data: { total: 50, occupied: 30, available: 19 } }, { data: { total: 50, occupied: 60, available: -10 } },
        { data: { total: 1_000_001, occupied: 0, available: 1_000_001 } },
        { data: { total: 50, occupied: 29.5, available: 20.5 } }, { data: { ...rawParking.data, source: 'private' } }
    ]) assert.throws(() => validateAvailabilityEvent({ ...rawParking, ...changes }), invalid, JSON.stringify(changes));
});

test('projects parking floor and zone rollups with authoritative snapshots and explicit space states', () => {
    const layout = [{ key: 'P1', kind: 'building' }, { key: 'L1', parentKey: 'P1', kind: 'floor' },
        { key: 'L2', parentKey: 'P1', kind: 'floor' }, { key: 'east', parentKey: 'L1', kind: 'zone' },
        { key: 'west', parentKey: 'L1', kind: 'zone' }, { key: 'EV-01', parentKey: 'east', kind: 'space' }];
    const garage = parking({ resourceKey: 'P1', observedAt: secondTime,
        data: { total: 145, occupied: 91, available: 40, reserved: 8, unavailable: 4, unknown: 2 } });
    const east = parking({ resourceKey: 'east', observedAt: secondTime,
        data: { total: 45, occupied: 33, available: 10, reserved: 2 } });
    const ev = parking({ resourceKey: 'EV-01', observedAt: secondTime,
        data: { total: 1, occupied: 1, available: 0 } });
    const stale = parking({ resourceKey: 'west' });
    const result = projectParkingAvailability([stale, ev, garage, east], layout, now, 25_000);
    assert.deepEqual(result.total, { status: 'fresh', data: garage.data, resourceKeys: ['P1'] });
    assert.deepEqual(result.groups, [
        { resourceKey: 'L1', status: 'partial', data: east.data, resourceKeys: ['east'] },
        { resourceKey: 'L2', status: 'unknown' },
        { resourceKey: 'east', status: 'fresh', data: east.data, resourceKeys: ['east'] },
        { resourceKey: 'west', status: 'unknown' }
    ]);
    assert.throws(() => parking({ resourceKey: 'EV-01', data: { total: 1, occupied: 1, available: 0, reserved: 1 } }), invalid);
    assert.deepEqual(projectAvailability(garage, now, 25_000), { status: 'fresh', kind: 'parking', serviceId: 'garage',
        resourceKey: 'P1', observedAt: secondTime, data: garage.data });
});

test('adds disjoint parking categories across fresh and legacy floors while marking unmapped capacity partial', () => {
    const layout = [{ key: 'floor-a', kind: 'floor', capacity: 75 }, { key: 'A', parentKey: 'floor-a', kind: 'zone' },
        { key: 'B', parentKey: 'floor-a', kind: 'zone' }];
    const a = parking({ resourceKey: 'A', data: { total: 30, occupied: 20, available: 7, reserved: 3 } });
    const b = parking({ resourceKey: 'B', data: { total: 25, occupied: 15, available: 10 } });
    const result = projectParkingAvailability([a, b], layout, now, 60_000);
    assert.deepEqual(result.total, { status: 'partial', data: { total: 55, occupied: 35, available: 17, reserved: 3 },
        resourceKeys: ['A', 'B'] });
});

test('retains PMS room inventory when a stay quote expires and keeps cancellation terms public-safe', () => {
    const data = { checkIn: '2027-01-07', checkOut: '2027-01-10', availableRooms: 4,
        rateMinor: 6350000, currency: 'vnd', rateBasis: 'stay', taxes: 'included', rateExpiresAt: secondTime,
        cancellation: { policy: 'free-until', deadline: '2027-01-05T18:00:00+07:00' } };
    const event = validateAvailabilityEvent({ ...rawHotel, data });
    const expected = { ...data, currency: 'VND', cancellation: { policy: 'free-until', deadline: '2027-01-05T11:00:00.000Z' } };
    assert.deepEqual(projectAvailability(event, now - 1, 900_000), { status: 'fresh', kind: 'hotel',
        serviceId: event.serviceId, resourceKey: event.resourceKey, observedAt: firstTime, data: expected });
    assert.deepEqual(projectAvailability(event, now, 900_000), { status: 'fresh', kind: 'hotel',
        serviceId: event.serviceId, resourceKey: event.resourceKey, observedAt: firstTime,
        data: { checkIn: data.checkIn, checkOut: data.checkOut, availableRooms: 4 }, rateStatus: 'stale' });
    assert.deepEqual(decideAvailabilityEvent(event, validateAvailabilityEvent({ ...rawHotel, data: { ...data, taxes: 'excluded' } })),
        { decision: 'conflict', accept: false });
    for (const changes of [{ rateMinor: undefined }, { rateBasis: 'week' }, { taxes: 'guess' }, { rateExpiresAt: 'yesterday' },
        { cancellation: { policy: 'free-until' } }, { cancellation: { policy: 'non-refundable', deadline: secondTime } },
        { cancellation: { ...data.cancellation, guestName: 'private' } }, { guest: 'private' }, { roomNumber: '207' }]) {
        assert.throws(() => validateAvailabilityEvent({ ...rawHotel, data: { ...data, ...changes } }), invalid);
    }
});

test('validates hotel stays, counts and optional rate/currency pairs without conflating rooms and rates', () => {
    assert.deepEqual(validateAvailabilityEvent(rawHotel), rawHotel);
    const { rateMinor, currency, ...withoutRate } = rawHotel.data;
    assert.deepEqual(validateAvailabilityEvent({ ...rawHotel, data: withoutRate }).data, withoutRate);
    assert.deepEqual(validateAvailabilityEvent({ ...rawHotel, data: { ...rawHotel.data, currency: 'vnd', rateMinor: 0 } }).data,
        { ...rawHotel.data, rateMinor: 0 });
    for (const updates of [{ checkIn: '2026-11-31' }, { checkOut: rawHotel.data.checkIn }, { checkOut: '2026-11-24' },
        { checkIn: '2026-11-25T00:00Z' }, { availableRooms: -1 }, { availableRooms: 1_000_001 },
        { rateMinor: 1_000_000_000_001 }, { rateMinor: 2.5 }, { currency: 'VN' }, { currency: undefined }, { rateMinor: undefined }
    ]) assert.throws(() => validateAvailabilityEvent({ ...rawHotel, data: { ...rawHotel.data, ...updates } }), invalid);
});

test('classifies the initial observation, next sequence, replay, conflicts, late data and gaps', () => {
    const previous = parking();
    const next = parking({ sequence: 2, eventId: 'event-2', observedAt: secondTime });
    assert.deepEqual(decideAvailabilityEvent(null, previous), { decision: 'newer', accept: true });
    assert.deepEqual(decideAvailabilityEvent(previous, next), { decision: 'newer', accept: true });
    assert.deepEqual(decideAvailabilityEvent(previous, { ...previous, data: { available: 20, total: 50, occupied: 30 } }),
        { decision: 'duplicate', accept: false });
    for (const conflict of [parking({ eventId: 'different' }), parking({ sequence: 9 }),
        parking({ data: { total: 50, occupied: 31, available: 19 } }), parking({ providerId: 'alternate' })]) {
        assert.deepEqual(decideAvailabilityEvent(previous, conflict), { decision: 'conflict', accept: false });
    }
    assert.deepEqual(decideAvailabilityEvent(next, previous), { decision: 'out-of-order', accept: false });
    assert.deepEqual(decideAvailabilityEvent(next, parking({ sequence: 3, eventId: 'event-3' })),
        { decision: 'out-of-order', accept: false });
    assert.deepEqual(decideAvailabilityEvent(previous, { ...next, sequence: 5 }),
        { decision: 'gap', accept: true, missingSequences: 3 });
});

test('projects a public allowlist with deterministic freshness and suppresses counts and rates when stale', () => {
    const internalData = { ...rawParking.data, providerToken: 'secret' };
    const event = { ...parking(), data: internalData, traceId: 'private' };
    const publicFields = { serviceId: event.serviceId, resourceKey: event.resourceKey, kind: 'parking', observedAt: firstTime };
    assert.deepEqual(projectAvailability(event, new Date(now), 60_000), { status: 'fresh', ...publicFields, data: rawParking.data });
    assert.deepEqual(projectAvailability(event, now + 1, 60_000), { status: 'stale', ...publicFields });
    for (const result of [projectAvailability(null, now, 60_000), projectAvailability(event, NaN, 60_000),
        projectAvailability(event, Date.parse(firstTime) - 1, 60_000), projectAvailability(event, now, -1)]) {
        assert.deepEqual(result, { status: 'unknown' });
    }
    const hotel = validateAvailabilityEvent(rawHotel);
    assert.deepEqual(projectAvailability(hotel, now, 60_000), { status: 'fresh', kind: 'hotel',
        serviceId: rawHotel.serviceId, resourceKey: rawHotel.resourceKey, observedAt: firstTime, data: rawHotel.data });
    assert.deepEqual(projectAvailability(hotel, now + 1, 60_000), { status: 'stale', kind: 'hotel',
        serviceId: rawHotel.serviceId, resourceKey: rawHotel.resourceKey, observedAt: firstTime });
});

const resources = [{ key: 'building' }, { key: 'floor-a', parentKey: 'building' },
    { key: 'zone-a', parentKey: 'floor-a' }, { key: 'floor-b', parentKey: 'building' }];
const building = parking();
const floorA = parking({ resourceKey: 'floor-a', data: { total: 30, occupied: 21, available: 9 }, observedAt: secondTime });
const floorB = parking({ resourceKey: 'floor-b', data: { total: 20, occupied: 10, available: 10 }, observedAt: secondTime });

test('rolls up a fresh parent or fresh descendants without double-counting', () => {
    const zone = parking({ resourceKey: 'zone-a', data: { total: 10, occupied: 10, available: 0 }, observedAt: secondTime });
    const alternate = parking({ ...floorA, providerId: 'other-feed', eventId: 'other-event' });
    assert.deepEqual(aggregateParking([floorA, zone, building, floorB], resources, now, 60_000),
        { status: 'fresh', data: building.data, resourceKeys: ['building'] });
    assert.deepEqual(aggregateParking([zone, floorB, alternate, building, floorA], resources, now, 25_000),
        { status: 'fresh', data: { total: 50, occupied: 31, available: 19 }, resourceKeys: ['floor-a', 'floor-b'] });
    assert.deepEqual(aggregateParking([building, zone], resources, now, 25_000),
        { status: 'partial', data: zone.data, resourceKeys: ['zone-a'] });
});

test('handles competing feeds, unavailable branches and invalid or mixed hierarchies conservatively', () => {
    const competing = parking({ ...floorA, providerId: 'other-feed', data: { total: 30, occupied: 22, available: 8 } });
    assert.deepEqual(aggregateParking([floorA, competing, floorB], resources, now, 25_000),
        { status: 'partial', data: floorB.data, resourceKeys: ['floor-b'] });
    const newest = parking({ ...competing, observedAt: '2026-11-25T08:01:00.001Z' });
    assert.deepEqual(aggregateParking([floorA, newest, floorB], resources, now + 1, 25_000),
        { status: 'fresh', data: { total: 50, occupied: 32, available: 18 }, resourceKeys: ['floor-a', 'floor-b'] });
    for (const result of [aggregateParking([building], resources, now, 25_000),
        aggregateParking([floorA], [{ key: 'floor-a', parentKey: 'floor-a' }], now, 25_000),
        aggregateParking([floorA], [{ key: 'floor-a', parentKey: 'missing' }], now, 25_000),
        aggregateParking([floorA, { ...floorB, serviceId: 'another-garage' }], resources, now, 25_000)]) {
        assert.deepEqual(result, { status: 'unknown' });
    }
});
