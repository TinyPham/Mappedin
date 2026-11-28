import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateOpeningSchedule, formatOpeningLocalDateTime, parseOpeningLocalDateTime, validateOpeningSchedule } from './openingHours';

const hours = (open: string, close: string) => ({ open, close });
const weekdays = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const alwaysOpen = Object.fromEntries(weekdays.map(day => [day, [hours('00:00', '24:00')]]));

function at(input: unknown, instant: string, timezone?: string) {
    return evaluateOpeningSchedule(validateOpeningSchedule(input), new Date(instant), timezone);
}

test('reports unknown for an absent structured schedule', () => {
    assert.equal(validateOpeningSchedule(null), null);
    assert.deepEqual(at(null, '2026-11-23T00:00:00Z'), {
        state: 'unknown', nextChangeAt: null, asOf: '2026-11-23T00:00:00.000Z'
    });
});

test('finds the next opening, respects split shifts, and excludes the closing instant', () => {
    const schedule = { weekly: { mon: [hours('13:00', '18:00'), hours('09:00', '12:00')] } };
    assert.equal(at(schedule, '2026-11-22T23:59:00Z').nextChangeAt, '2026-11-23T02:00:00.000Z');
    assert.deepEqual(at(schedule, '2026-11-23T02:00:00Z'), {
        state: 'open', nextChangeAt: '2026-11-23T04:30:00.000Z', asOf: '2026-11-23T02:00:00.000Z'
    });
    assert.deepEqual(at(schedule, '2026-11-23T05:00:00Z'), {
        state: 'closed', nextChangeAt: '2026-11-23T06:00:00.000Z', asOf: '2026-11-23T05:00:00.000Z'
    });
    assert.equal(at(schedule, '2026-11-23T11:00:00Z').nextChangeAt, '2026-11-30T02:00:00.000Z');
});

test('uses an inclusive closing-soon threshold and allows it to be disabled', () => {
    const schedule = { weekly: { mon: [hours('09:00', '12:00')] }, closingSoonMinutes: 15 };
    assert.equal(at(schedule, '2026-11-23T04:44:59.999Z').state, 'open');
    assert.deepEqual(at(schedule, '2026-11-23T04:45:00Z'), {
        state: 'closing-soon', nextChangeAt: '2026-11-23T05:00:00.000Z', asOf: '2026-11-23T04:45:00.000Z'
    });
    assert.equal(at({ ...schedule, closingSoonMinutes: 0 }, '2026-11-23T04:55:00Z').state, 'open');
});

test('carries Sunday hours into Monday and joins touching windows across midnight', () => {
    const schedule = { weekly: { sun: [hours('22:00', '02:00')], mon: [hours('02:00', '05:00')] } };
    assert.equal(at(schedule, '2026-11-22T15:00:00Z').nextChangeAt, '2026-11-22T21:30:00.000Z');
    assert.equal(at(schedule, '2026-11-22T17:00:00Z').state, 'open');
    assert.equal(at(schedule, '2026-11-22T22:00:00Z').state, 'closed');
});

test('a closed local date cuts off a weekly overnight shift at midnight', () => {
    const schedule = {
        weekly: { mon: [hours('22:00', '02:00')] },
        exceptions: [{ date: '2026-11-24', closed: true }]
    };
    assert.equal(at(schedule, '2026-11-23T16:45:00Z').nextChangeAt, '2026-11-23T17:00:00.000Z');
    assert.equal(at(schedule, '2026-11-23T17:00:00Z').state, 'closed');
});

test('special hours own their local date and can extend into a regular day', () => {
    const schedule = {
        weekly: { mon: [hours('22:00', '02:00')], tue: [hours('09:00', '17:00')] },
        exceptions: [{ date: '2026-11-24', intervals: [hours('23:00', '03:00')] }]
    };
    assert.equal(at(schedule, '2026-11-23T18:00:00Z').state, 'closed');
    assert.equal(at(schedule, '2026-11-24T03:00:00Z').nextChangeAt, '2026-11-24T16:00:00.000Z');
    assert.equal(at(schedule, '2026-11-24T18:00:00Z').state, 'open');
    assert.equal(at(schedule, '2026-11-24T20:00:00Z').state, 'closed');
});

test('finds distant schedule changes and gives temporary closures priority', () => {
    const schedule = {
        weekly: alwaysOpen,
        exceptions: [{ date: '2027-01-12', intervals: [hours('12:00', '13:00')] }],
        temporaryClosures: [{ startAt: '2026-12-01T03:00:00+07:00', endAt: '2027-01-12T06:00:00Z' }]
    };
    assert.equal(at(schedule, '2026-11-25T00:00:00Z').nextChangeAt, '2026-11-30T19:30:00.000Z');
    assert.equal(at(schedule, '2026-11-30T20:00:00Z').state, 'closed');
    assert.equal(at(schedule, '2026-12-25T00:00:00Z').nextChangeAt, '2027-01-12T17:00:00.000Z');
    assert.equal(at(schedule, '2027-01-12T17:00:00Z').state, 'open');
    assert.equal(at({ weekly: alwaysOpen }, '2026-11-25T00:00:00Z').nextChangeAt, null);
    assert.equal(at({ weekly: {} }, '2026-11-25T00:00:00Z').nextChangeAt, null);
});

test('finds a special opening months ahead on an otherwise closed schedule', () => {
    const schedule = { weekly: {}, exceptions: [{ date: '2027-03-09', intervals: [hours('10:00', '12:00')] }] };
    assert.equal(at(schedule, '2026-11-25T00:00:00Z').nextChangeAt, '2027-03-09T03:00:00.000Z');
});

test('evaluates wall-clock hours in the supplied timezone during offset changes', () => {
    const schedule = { weekly: { sun: [hours('01:30', '03:30')] }, closingSoonMinutes: 0 };
    assert.equal(at(schedule, '2026-03-08T06:30:00Z', 'America/New_York').nextChangeAt, '2026-03-08T07:30:00.000Z');
    const repeated = { weekly: { sun: [hours('01:15', '01:45')] }, closingSoonMinutes: 0 };
    assert.equal(at(repeated, '2026-11-01T05:45:00Z', 'America/New_York').nextChangeAt, '2026-11-01T06:15:00.000Z');
    assert.equal(at(repeated, '2026-11-01T06:15:00Z', 'America/New_York').state, 'open');
    assert.equal(at(schedule, '2026-11-01T01:30:00Z', 'UTC').state, 'open');
});

test('round-trips editor timestamps and rejects nonexistent local times', () => {
    const instant = '2026-11-25T14:30:15.123Z';
    assert.equal(formatOpeningLocalDateTime(instant), '2026-11-25T21:30:15.123');
    assert.equal(parseOpeningLocalDateTime(formatOpeningLocalDateTime(instant)), instant);
    assert.equal(parseOpeningLocalDateTime('2026-11-01T01:30', 'America/New_York'), '2026-11-01T05:30:00.000Z');
    assert.throws(() => parseOpeningLocalDateTime('2026-03-08T02:30', 'America/New_York'), { status: 400 });
});

test('returns a canonical copy with sorted intervals and UTC closures', () => {
    const input = {
        weekly: { mon: [hours('13:00', '17:00'), hours('08:00', '12:00')] },
        temporaryClosures: [
            { startAt: '2026-12-01T08:00:00+07:00', endAt: '2026-12-01T09:00:00+07:00' },
            { startAt: '2026-12-01T09:00:00+07:00', endAt: '2026-12-01T11:00:00+07:00' }
        ]
    };
    const schedule = validateOpeningSchedule(input);
    assert.deepEqual(schedule?.weekly.mon, [hours('08:00', '12:00'), hours('13:00', '17:00')]);
    assert.deepEqual(schedule?.temporaryClosures, [{ startAt: '2026-12-01T01:00:00.000Z', endAt: '2026-12-01T04:00:00.000Z' }]);
    assert.equal(input.weekly.mon[0].open, '13:00');
    assert.deepEqual(validateOpeningSchedule(schedule), schedule);
});

test('rejects invalid schedules and overnight overlaps on effective days', () => {
    for (const invalid of [
        undefined, '09:00 – 17:00', [], {},
        { weekly: { monday: [] } },
        { weekly: { mon: [hours('09:00', '09:00')] } },
        { weekly: { mon: [hours('24:00', '02:00')] } },
        { weekly: { mon: [hours('09:00', '24:01')] } },
        { weekly: { mon: [hours('09:00', '12:00'), hours('11:00', '13:00')] } },
        { weekly: { sun: [hours('22:00', '02:00')], mon: [hours('01:30', '09:00')] } },
        { weekly: { wed: [hours('01:30', '09:00')] }, exceptions: [{ date: '2026-11-24', intervals: [hours('22:00', '02:00')] }] },
        { weekly: {}, exceptions: [{ date: '2026-02-29', closed: true }] },
        { weekly: {}, exceptions: [{ date: '2026-12-01', closed: true }, { date: '2026-12-01', intervals: [hours('08:00', '12:00')] }] },
        { weekly: {}, exceptions: [{ date: '2026-12-01', closed: true, intervals: [hours('08:00', '12:00')] }] },
        { weekly: {}, exceptions: [{ date: '2026-12-01', intervals: [] }] },
        { weekly: {}, temporaryClosures: [{ startAt: '2026-12-01T08:00:00', endAt: '2026-12-01T09:00:00Z' }] },
        { weekly: {}, temporaryClosures: [{ startAt: '2026-12-01T08:00:00Z', endAt: '2026-12-01T07:00:00Z' }] },
        { weekly: {}, temporaryClosures: [{ startAt: '0001-01-01T00:00:00+07:00', endAt: '0001-01-01T09:00:00Z' }] },
        { weekly: {}, closingSoonMinutes: -1 },
        { weekly: {}, closingSoonMinutes: 15.5 }
    ]) assert.throws(() => validateOpeningSchedule(invalid), { status: 400 });
});
