import assert from 'node:assert/strict';
import test from 'node:test';
import {createEngagementService, type EngagementStore, type FixtureSubject} from './engagementFixtures';

const site = 'engagement-test';
const otherSite = 'another-test';
const lounge = {partnerId: 'fixture-lounge', programId: 'lounge-access'};
const shuttle = {partnerId: 'fixture-shuttle', programId: 'shuttle-access'};
const instant = 1_800_000_000_000;
const eventId = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;

function fixtures() {
    const rows = new Map<string, FixtureSubject>();
    const key = (scope: string, subjectId: string) => `${scope}/${subjectId}`;
    const read = (scope, target) => {
        const row = rows.get(key(scope, target.subjectId));
        return row?.partnerId === target.partnerId && row.programId === target.programId ? structuredClone(row) : null;
    };
    const store: EngagementStore = {
        async create(scope, subject) { rows.set(key(scope, subject.subjectId), structuredClone(subject)); },
        async list(scope, program) {
            return [...rows.entries()].filter(([id, row]) => id.startsWith(`${scope}/`) &&
                row.partnerId === program.partnerId && row.programId === program.programId).map(([, row]) => structuredClone(row));
        },
        async read(scope, target) { return read(scope, target); },
        async change<T>(scope, target, _actorId, update) {
            const row = read(scope, target);
            const {next, result} = update(row);
            if (next === null) rows.delete(key(scope, target.subjectId));
            else rows.set(key(scope, target.subjectId), structuredClone(next));
            return result as T;
        }
    };
    let clock = instant;
    const localService = (atSite = site) => createEngagementService({site: atSite, store, now: () => clock});
    return {rows, localService, advance: (ms: number) => { clock += ms; }};
}

test('membership persists across service instances, isolates scope and purges the whole subject', async () => {
    const {rows, localService, advance} = fixtures();
    const subject = await localService().create(lounge, 1);
    const target = {...lounge, subjectId: subject.subjectId};
    assert.deepEqual(subject.membership.eligibility, {eligible: false, reason: 'no-consent'});
    const granted = await localService().membership(target, {action: 'grant', expectedRevision: 0, expiresAt: instant + 200}, 1);
    assert.deepEqual(granted.membership.eligibility, {eligible: true});
    assert.equal(JSON.stringify(granted).includes('memberRef'), false);
    await assert.rejects(localService().read({...shuttle, subjectId: target.subjectId}), {code: 'NOT_FOUND'});
    await assert.rejects(localService(otherSite).read(target), {code: 'NOT_FOUND'});
    assert.deepEqual((await localService().list(shuttle)).items, []);
    await assert.rejects(localService().membership(target, {action: 'revoke', expectedRevision: 0}, 1), {code: 'REVISION_CONFLICT'});
    advance(200);
    assert.deepEqual((await localService().read(target)).membership.eligibility, {eligible: false, reason: 'expired'});
    const revoked = await localService().membership(target, {action: 'revoke', expectedRevision: 1}, 1);
    assert.equal(revoked.membership.status, 'revoked');
    assert.equal([...rows.values()][0].membership?.memberRef, null);
    await localService().remove(target, {expectedRevision: 2}, 1);
    assert.equal(rows.size, 0);
    await assert.rejects(localService().read(target), {code: 'NOT_FOUND'});
});

test('notifications recheck current consent, authorized channels, flight context and campaign expiry', async () => {
    const {localService, advance} = fixtures();
    const target = {...lounge, subjectId: (await localService().create(lounge, 1)).subjectId};
    await localService().campaign(target, {eventId: eventId(1), ruleId: 'flight-reminder', channel: 'push', expiresAt: instant + 200}, 1);
    const deliver = () => localService().deliver(target, eventId(1), {outcome: 'success'}, 1);
    assert.equal((await deliver()).reason, 'no-consent');
    await localService().preferences(target, {expectedRevision: 1, optedIn: true, channels: ['email'], flightContext: true, expiresAt: instant + 1000}, 1);
    assert.equal((await deliver()).reason, 'channel-disabled');
    await localService().preferences(target, {expectedRevision: 2, optedIn: true, channels: ['push'], flightContext: false, expiresAt: instant + 1000}, 1);
    assert.equal((await deliver()).reason, 'flight-context-denied');
    await localService().preferences(target, {expectedRevision: 3, optedIn: true, channels: ['push'], flightContext: true, expiresAt: instant + 1000}, 1);
    const refused = await localService().preferences(target, {expectedRevision: 4, optedIn: false}, 1);
    assert.equal(refused.preferences.status, 'opted-out');
    assert.equal(refused.preferences.updatedAt, instant);
    assert.deepEqual(refused.preferences.channels, []);
    assert.equal((await deliver()).reason, 'no-consent');
    advance(200);
    assert.equal((await deliver()).reason, 'expired');
    assert.equal((await localService().read(target)).campaigns[0].status, 'expired');
    const sameEvent = {eventId: eventId(1), ruleId: 'flight-reminder', channel: 'push', expiresAt: instant + 200};
    assert.equal((await localService().campaign(target, sameEvent, 1)).duplicate, true);
    await assert.rejects(localService().campaign(target, {...sameEvent, expiresAt: instant + 400}, 1), {code: 'EVENT_ID_CONFLICT'});
});

test('campaigns are immutable by event ID and failed mock attempts consume rate budget across channels', async () => {
    const {rows, localService, advance} = fixtures();
    const target = {...lounge, subjectId: (await localService().create(lounge, 1)).subjectId};
    await localService().preferences(target, {expectedRevision: 0, optedIn: true, channels: ['push', 'email'], flightContext: false, expiresAt: instant + 7_200_000}, 1);
    const campaign = (number: number, channel = 'push') => ({eventId: eventId(number), ruleId: 'member-offer', channel, expiresAt: instant + 7_200_000});
    const add = (number: number, channel?: string) => localService().campaign(target, campaign(number, channel), 1);
    const deliver = (number: number, outcome = 'success') => localService().deliver(target, eventId(number), {outcome}, 1);
    await add(1);
    assert.equal((await deliver(1)).reason, 'membership-ineligible');
    await localService().membership(target, {action: 'grant', expectedRevision: 2, expiresAt: instant + 7_200_000}, 1);
    assert.equal((await add(1)).duplicate, true);
    await assert.rejects(add(1, 'email'), {code: 'EVENT_ID_CONFLICT'});
    assert.equal((await deliver(1, 'failure')).campaign.status, 'simulated-failed');
    const duplicate = await deliver(1);
    assert.equal(duplicate.reason, 'duplicate');
    assert.equal(duplicate.campaign.status, 'simulated-failed');
    await add(2, 'email'); await deliver(2);
    await add(3); await deliver(3);
    await add(4, 'email');
    assert.equal((await deliver(4)).reason, 'rate-limited');
    advance(3_600_000);
    assert.equal((await deliver(4)).campaign.status, 'simulated-delivered');
    assert.match((await localService().read(target)).campaigns[0].link, /^\/viewer-v3\?/);
    assert.ok((await localService().read(target)).audit.some(item => item.action === 'simulate-failure'));
    await assert.rejects(localService().remove(target, {expectedRevision: 3}, 1), {code: 'REVISION_CONFLICT'});
    await localService().remove(target, {expectedRevision: 10}, 1);
    assert.equal(rows.size, 0);
});

test('concurrent attempts on the same event return one receipt and one duplicate', async () => {
    const {localService} = fixtures();
    const service = localService();
    const target = {...lounge, subjectId: (await service.create(lounge, 1)).subjectId};
    await service.preferences(target, {expectedRevision: 0, optedIn: true, channels: ['in-app'], flightContext: false,
        expiresAt: instant + 200}, 1);
    await service.campaign(target, {eventId: eventId(1), ruleId: 'airport-update', channel: 'in-app', expiresAt: instant + 100}, 1);
    const responses = await Promise.all([service.deliver(target, eventId(1), {outcome: 'success'}, 1),
        localService().deliver(target, eventId(1), {outcome: 'failure'}, 2)]);
    assert.deepEqual(responses.map(response => response.reason), [null, 'duplicate']);
    assert.deepEqual(responses[0].campaign, responses[1].campaign);
    assert.equal(responses[0].subject.revision, 3);
    assert.equal((await service.read(target)).audit.filter(entry => entry.action.startsWith('simulate-')).length, 1);
});
