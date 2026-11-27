import {randomUUID} from 'node:crypto';
import {
    changeMembershipConsent, decideNotification, membershipEligibility,
    type MembershipConsent, type NotificationChannel, type NotificationReservation
} from './governance';
import {conflict, flag, integer, invalid, list, missing, object} from './model';

const programs = [
    {partnerId: 'fixture-lounge', programId: 'lounge-access', label: 'Đối tác phòng chờ (mô phỏng)', benefit: 'Quyền vào phòng chờ'},
    {partnerId: 'fixture-shuttle', programId: 'shuttle-access', label: 'Đối tác xe đưa đón (mô phỏng)', benefit: 'Quyền sử dụng xe đưa đón'}
] as const;
const rules = [
    {id: 'airport-update', label: 'Cập nhật sân bay', requiresMembership: false, requiresFlightContext: false},
    {id: 'member-offer', label: 'Ưu đãi hội viên', requiresMembership: true, requiresFlightContext: false},
    {id: 'flight-reminder', label: 'Nhắc chuyến bay mô phỏng', requiresMembership: false, requiresFlightContext: true}
] as const;
const fixtureChannels = ['in-app', 'push', 'email'] as const;
const rate = {maxAttempts: 3, windowMs: 3_600_000} as const;
const maxConsentMs = 30 * 86_400_000;
const maxCampaignMs = 86_400_000;
const subjectLimit = 50;
const campaignLimit = 100;
const auditLimit = 100;
export const engagementCatalog = {programs, rules, channels: fixtureChannels, rate, maxConsentMs, maxCampaignMs, subjectLimit, campaignLimit};

export type EngagementProgram = {partnerId: string; programId: string};
export type EngagementTarget = EngagementProgram & {subjectId: string};
type Preferences = {actorId: number; updatedAt: number} & (
    {optedIn: true; channels: NotificationChannel[]; flightContext: boolean; expiresAt: number} | {optedIn: false}
);
type Campaign = {
    eventId: string; ruleId: typeof rules[number]['id']; channel: NotificationChannel; expiresAt: number;
    attempt: {outcome: 'success' | 'failure'; at: number} | null;
};
type AuditAction = 'create' | 'grant' | 'revoke' | 'opt-in' | 'opt-out' | 'create-campaign' | 'simulate-success' | 'simulate-failure';
type AuditEntry = {action: AuditAction; actorId: number; at: number; eventId?: string};
export type FixtureSubject = EngagementTarget & {
    revision: number; membership: MembershipConsent | null; preferences: Preferences | null;
    campaigns: Campaign[]; audit: AuditEntry[];
};

export interface EngagementStore {
    create(site: string, subject: FixtureSubject, actorId: number): Promise<void>;
    list(site: string, program: EngagementProgram): Promise<FixtureSubject[]>;
    read(site: string, target: EngagementTarget): Promise<FixtureSubject | null>;
    /** Read, decide and write under one lock. A null replacement physically deletes the subject. */
    change<T>(site: string, target: EngagementTarget, actorId: number, update: (current: FixtureSubject | null) => {
        next: FixtureSubject | null; result: T
    }): Promise<T>;
}

function programFrom(scope: EngagementProgram) {
    return programs.find(program => program.partnerId === scope.partnerId && program.programId === scope.programId) ??
        missing('Không tìm thấy chương trình thử nghiệm.');
}

function ruleFrom(ruleId: unknown) {
    return rules.find(rule => rule.id === ruleId) ?? invalid('Quy tắc thông báo thử nghiệm không hợp lệ.');
}

function fixtureId(value: unknown): string {
    if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value)) {
        invalid('Mã thử nghiệm phải là UUID ngẫu nhiên.');
    }
    return value.toLowerCase();
}

function fixtureChannel(value: unknown): NotificationChannel {
    return fixtureChannels.find(channel => channel === value) ?? invalid('Kênh mô phỏng không hợp lệ.');
}

function expiry(value: unknown, now: number, maxMs: number) {
    return integer(value, now + 1, now + maxMs);
}

function requireRevision(row: FixtureSubject, raw: unknown) {
    const expected = integer(raw, 0, 2_147_483_646);
    if (row.revision !== expected) conflict('REVISION_CONFLICT', 'Dữ liệu thử nghiệm đã thay đổi. Hãy tải lại.');
}

function record(row: FixtureSubject, action: AuditAction, actorId: number, at: number, eventId?: string): FixtureSubject {
    const entry = eventId ? {action, actorId, at, eventId} : {action, actorId, at};
    return {...row, audit: [...row.audit.slice(1 - auditLimit), entry]};
}

export function createEngagementService({site, store, now = Date.now}: {site: string; store: EngagementStore; now?: () => number}) {
    if (!/^[A-Za-z0-9_-]{1,50}$/.test(site)) invalid('Mã site không hợp lệ.');

    function scoped(target: EngagementTarget): EngagementTarget {
        const {partnerId, programId} = programFrom(target);
        return {partnerId, programId, subjectId: fixtureId(target.subjectId)};
    }

    const identity = ({partnerId, programId, subjectId}: EngagementTarget) => ({siteId: site, partnerId, programId, subjectId});
    function summary(row: FixtureSubject, at: number) {
        const consent = row.membership;
        const preferences = row.preferences;
        const grant = preferences?.optedIn === true ? preferences : null;
        const optedIn = Boolean(grant && at >= grant.updatedAt && at < grant.expiresAt);
        const preferenceStatus = !preferences ? 'unset' : !grant ? 'opted-out' : optedIn ? 'opted-in' :
            at >= grant.expiresAt ? 'expired' : 'not-yet-valid';
        return {
            subjectId: row.subjectId, revision: row.revision,
            membership: {status: consent?.status ?? 'unset', expiresAt: consent?.expiresAt ?? null,
                eligibility: membershipEligibility(consent, identity(row), at)},
            preferences: {optedIn, status: preferenceStatus, channels: grant?.channels ?? [], flightContext: grant?.flightContext ?? false,
                expiresAt: grant?.expiresAt ?? null, updatedAt: preferences?.updatedAt ?? null}
        };
    }

    function campaignView(campaign: Campaign, at: number) {
        const {eventId, ruleId, channel, expiresAt, attempt} = campaign;
        const status = attempt ? (attempt.outcome === 'success' ? 'simulated-delivered' : 'simulated-failed') :
            at >= expiresAt ? 'expired' : 'pending';
        return {eventId, ruleId, channel, expiresAt, status, attemptedAt: attempt?.at ?? null,
            link: ruleId !== 'flight-reminder' && at < expiresAt ? `/viewer-v3?${new URLSearchParams({site, channel: 'web'})}` : null};
    }

    const view = (row: FixtureSubject, at: number) => ({...summary(row, at),
        campaigns: [...row.campaigns].reverse().map(campaign => campaignView(campaign, at)),
        audit: [...row.audit].reverse()});

    function change<T>(target: EngagementTarget, actorId: number,
        update: (row: FixtureSubject, at: number) => {next: FixtureSubject | null; result: T}) {
        return store.change(site, scoped(target), actorId, row => update(row ?? missing('Không tìm thấy hồ sơ thử nghiệm.'), now()));
    }

    return {
        async list(scope: EngagementProgram) {
            const rows = await store.list(site, programFrom(scope));
            const at = now();
            return {items: rows.map(row => summary(row, at))};
        },
        async create(scope: EngagementProgram, actorId: number) {
            const {partnerId, programId} = programFrom(scope);
            const at = now();
            const row = record({partnerId, programId, subjectId: randomUUID(), revision: 0,
                membership: null, preferences: null, campaigns: [], audit: []}, 'create', actorId, at);
            await store.create(site, row, actorId);
            return view(row, at);
        },
        async read(target: EngagementTarget) {
            const row = await store.read(site, scoped(target));
            return view(row ?? missing('Không tìm thấy hồ sơ thử nghiệm.'), now());
        },
        async membership(target: EngagementTarget, input: unknown, actorId: number) {
            const {action} = object(input);
            if (action !== 'grant' && action !== 'revoke') invalid('Thao tác đồng ý hội viên không hợp lệ.');
            const body = object(input, action === 'grant' ? ['action', 'expectedRevision', 'expiresAt'] : ['action', 'expectedRevision']);
            return change(target, actorId, (row, at) => {
                requireRevision(row, body.expectedRevision);
                const command = {identity: identity(row), expectedRevision: row.membership?.revision ?? 0};
                const consent = action === 'grant'
                    ? changeMembershipConsent(row.membership, {...command, type: 'grant', memberRef: randomUUID(),
                        expiresAt: expiry(body.expiresAt, at, maxConsentMs)}, at)
                    : changeMembershipConsent(row.membership, {...command, type: 'revoke'}, at);
                if (row.membership?.revision === consent.revision) return {next: row, result: view(row, at)};
                const next = record({...row, membership: consent, revision: row.revision + 1}, action, actorId, at);
                return {next, result: view(next, at)};
            });
        },
        async preferences(target: EngagementTarget, input: unknown, actorId: number) {
            const optedIn = flag(object(input).optedIn);
            const body = object(input, optedIn ? ['expectedRevision', 'optedIn', 'channels', 'flightContext', 'expiresAt'] :
                ['expectedRevision', 'optedIn']);
            return change(target, actorId, (row, at) => {
                requireRevision(row, body.expectedRevision);
                const channels = optedIn ? [...new Set(list(body.channels, fixtureChannels.length, fixtureChannel))] : [];
                if (optedIn && !channels.length) invalid('Chọn ít nhất một kênh mô phỏng.');
                const preferences: Preferences = optedIn ? {optedIn: true, channels, flightContext: flag(body.flightContext),
                    expiresAt: expiry(body.expiresAt, at, maxConsentMs), updatedAt: at, actorId} : {optedIn: false, updatedAt: at, actorId};
                if (!optedIn && row.preferences?.optedIn === false) return {next: row, result: view(row, at)};
                const next = record({...row, preferences, revision: row.revision + 1}, optedIn ? 'opt-in' : 'opt-out', actorId, at);
                return {next, result: view(next, at)};
            });
        },
        async campaign(target: EngagementTarget, input: unknown, actorId: number) {
            const body = object(input, ['eventId', 'ruleId', 'channel', 'expiresAt']);
            const eventId = fixtureId(body.eventId), ruleId = ruleFrom(body.ruleId).id, channel = fixtureChannel(body.channel);
            return change(target, actorId, (row, at) => {
                const existing = row.campaigns.find(campaign => campaign.eventId === eventId);
                if (existing) {
                    if (existing.ruleId !== ruleId || existing.channel !== channel || existing.expiresAt !== body.expiresAt)
                        conflict('EVENT_ID_CONFLICT', 'Mã thông báo đã được dùng với cấu hình khác.');
                    return {next: row, result: {subject: view(row, at), campaign: campaignView(existing, at), duplicate: true}};
                }
                if (row.campaigns.length >= campaignLimit) conflict('CAMPAIGN_LIMIT', 'Hồ sơ đã đạt giới hạn thông báo thử nghiệm.');
                const campaign: Campaign = {eventId, ruleId, channel, expiresAt: expiry(body.expiresAt, at, maxCampaignMs), attempt: null};
                const next = record({...row, revision: row.revision + 1, campaigns: [...row.campaigns, campaign]},
                    'create-campaign', actorId, at, eventId);
                return {next, result: {subject: view(next, at), campaign: campaignView(campaign, at), duplicate: false}};
            });
        },
        async deliver(target: EngagementTarget, rawEventId: string, input: unknown, actorId: number) {
            const eventId = fixtureId(rawEventId), {outcome} = object(input, ['outcome']);
            if (outcome !== 'success' && outcome !== 'failure') invalid('Kết quả mô phỏng không hợp lệ.');
            return change(target, actorId, (row, at) => {
                const current = row.campaigns.find(campaign => campaign.eventId === eventId) ?? missing('Không tìm thấy thông báo thử nghiệm.');
                const denied = (reason: string) => ({next: row, result: {subject: view(row, at), reason, campaign: campaignView(current, at)}});
                if (current.attempt) return denied('duplicate');
                const {siteId, subjectId} = identity(row);
                const rule = ruleFrom(current.ruleId), preference = row.preferences;
                const history: NotificationReservation[] = row.campaigns.flatMap(campaign => campaign.attempt ? [{siteId, subjectId,
                    eventId: campaign.eventId, channel: campaign.channel, reservedAt: campaign.attempt.at, expiresAt: campaign.expiresAt}] : []);
                const decision = decideNotification({siteId, subjectId, ...current, requiresFlightContext: rule.requiresFlightContext},
                    preference?.optedIn && at >= preference.updatedAt ? {...preference, siteId, subjectId} : null, history, rate, at);
                if ('reason' in decision) return denied(decision.reason);
                if (rule.requiresMembership && !membershipEligibility(row.membership, identity(row), at).eligible) {
                    return denied('membership-ineligible');
                }
                // The receipt itself is the simulation. The write and all eligibility checks share the same transaction.
                const campaign: Campaign = {...current, attempt: {outcome, at: decision.reservation.reservedAt}};
                const next = record({...row, revision: row.revision + 1, campaigns: row.campaigns.map(item => item === current ? campaign : item)},
                    outcome === 'success' ? 'simulate-success' : 'simulate-failure', actorId, at, eventId);
                return {next, result: {subject: view(next, at), reason: null as string | null, campaign: campaignView(campaign, at)}};
            });
        },
        async remove(target: EngagementTarget, input: unknown, actorId: number) {
            const body = object(input, ['expectedRevision']);
            return change(target, actorId, row => {
                requireRevision(row, body.expectedRevision);
                return {next: null, result: {deleted: true}};
            });
        }
    };
}
