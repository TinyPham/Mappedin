import assert from 'node:assert/strict';
import test from 'node:test';
import {
    canAccessPartnerResource, createProposal, transitionProposal,
    changeMembershipConsent, membershipEligibility, decideNotification,
    type PartnerPrincipal, type PartnerResource, type StaffPrincipal, type ProposalCommand,
    type NotificationCandidate, type NotificationPreference
} from './governance';

const time = 1_800_000_000_000;
const site = {siteId: 'airport', partnerId: 'partner-a'};
const place = {...site, kind: 'place' as const, placeId: 'branch-a'};
const asset = {...site, kind: 'asset' as const, assetId: 'image-a'};
const author: PartnerPrincipal = {
    id: 'editor-a', role: 'partner-editor', status: 'active',
    grants: [{...site, placeIds: ['branch-a'], assetIds: ['image-a']}]
};
const reviewer: StaffPrincipal = {id: 'reviewer-a', role: 'reviewer', status: 'active', siteIds: ['airport']};
const publisher: StaffPrincipal = {...reviewer, id: 'publisher-a', role: 'publisher'};
const change = {kind: 'gallery' as const, contentHash: 'a'.repeat(64), assetIds: ['image-a']};
const context = {now: time, currentBaseRevision: 7, author};
const newProposal = () => createProposal(author, {id: 'proposal-a', target: place, change, baseRevision: 7}, time);
const submitted = () => transitionProposal(newProposal(), author, {type: 'submit', expectedRevision: 1}, context);
const approved = () => transitionProposal(submitted(), reviewer, {type: 'approve', expectedRevision: 2}, context);

test('partner access requires active status and a grant that matches the full site, partner and resource scope', () => {
    assert.equal(canAccessPartnerResource(author, place), true);
    assert.equal(canAccessPartnerResource(author, asset), true);
    for (const resource of [{...place, siteId: 'other'}, {...place, partnerId: 'partner-b'},
        {...place, placeId: 'branch-b'}, {...asset, assetId: 'image-b'}]) {
        assert.equal(canAccessPartnerResource(author, resource), false);
    }
    for (const principal of [{...author, status: 'revoked'} as const, {...author, grants: []},
        {...author, status: 'pending'} as const, reviewer, null]) {
        assert.equal(canAccessPartnerResource(principal, place), false);
    }
    assert.equal(canAccessPartnerResource({...author, grants: [
        {...author.grants[0], placeIds: []},
        {...author.grants[0], siteId: 'other'}
    ]}, place), false);
    assert.equal(canAccessPartnerResource(author, {...asset, kind: 'unknown'} as unknown as PartnerResource), false);
});

test('proposal creation checks place and asset grants and takes an immutable copy of metadata', () => {
    const request = {id: 'proposal-a', target: {...place}, change: {...change, assetIds: ['image-a', 'image-a']}, baseRevision: 7};
    const draft = createProposal(author, request, time);
    request.target.placeId = 'elsewhere';
    request.change.assetIds.push('image-b');
    assert.deepEqual(draft.target, place);
    assert.deepEqual(draft.change.assetIds, ['image-a']);
    assert.equal(draft.state, 'draft');
    assert.equal(draft.revision, 1);
    assert.equal(draft.authorId, author.id);
    assert.throws(() => createProposal(author, {...request, target: {...place, partnerId: 'b'}}, time),
        {code: 'FORBIDDEN'});
    assert.throws(() => createProposal(author, {...request, target: place}, time), {code: 'FORBIDDEN'});
    assert.throws(() => createProposal(author, {...request, target: place,
        change: {...change, contentHash: 'bad'}}, time), {code: 'INVALID_INPUT'});
});

test('proposal rework and approval require separated, site-scoped reviewers and current grants', () => {
    const proposal = submitted();
    const approve: ProposalCommand = {type: 'approve', expectedRevision: 2};
    assert.equal(proposal.state, 'submitted');
    assert.equal(proposal.revision, 2);
    assert.throws(() => transitionProposal(proposal, {...reviewer, id: author.id}, approve, context), {code: 'FORBIDDEN'});
    assert.throws(() => transitionProposal(proposal, {...reviewer, siteIds: ['wrong']}, approve, context), {code: 'FORBIDDEN'});
    assert.throws(() => transitionProposal(proposal, author, approve, context), {code: 'FORBIDDEN'});
    assert.throws(() => transitionProposal(proposal, reviewer, approve,
        {...context, author: {...author, status: 'revoked'}}), {code: 'FORBIDDEN'});
    assert.throws(() => transitionProposal(proposal, reviewer, approve,
        {...context, author: {...author, grants: [{...author.grants[0], assetIds: []}]}}), {code: 'FORBIDDEN'});
    const rework = transitionProposal(proposal, reviewer, {type: 'request-changes', expectedRevision: 2}, context);
    assert.equal(rework.state, 'changes-requested');
    assert.equal(rework.reviewedBy, reviewer.id);
    const edits = {kind: 'opening-hours' as const, contentHash: 'b'.repeat(64), assetIds: []};
    const edited = transitionProposal(rework, author, {type: 'edit', expectedRevision: 3, change: edits}, context);
    assert.equal(edited.state, 'draft');
    assert.equal(edited.reviewedBy, null);
    assert.deepEqual(edited.change, edits);
    const rejected = transitionProposal(proposal, reviewer, {type: 'reject', expectedRevision: 2}, context);
    assert.equal(rejected.state, 'rejected');
    assert.throws(() => transitionProposal(rejected, author, {type: 'submit', expectedRevision: 3}, context),
        {code: 'INVALID_TRANSITION'});
});

test('proposal CAS and rebase require both revisions, replacing approval with a fresh draft', () => {
    const proposal = submitted();
    assert.throws(() => transitionProposal(proposal, reviewer, {type: 'approve', expectedRevision: 1}, context),
        {code: 'REVISION_CONFLICT'});
    assert.throws(() => transitionProposal(proposal, reviewer, {type: 'approve', expectedRevision: 2},
        {...context, currentBaseRevision: 8}), {code: 'BASE_CHANGED'});
    const saved = approved();
    const job = transitionProposal(saved, publisher, {type: 'schedule', expectedRevision: 3, publishAt: time + 100}, context);
    const rebase = {type: 'rebase' as const, expectedRevision: 4, expectedBaseRevision: 8, change};
    assert.throws(() => transitionProposal(job, author, rebase, context), {code: 'BASE_CHANGED'});
    const rebased = transitionProposal(job, author, rebase,
        {...context, currentBaseRevision: 8, now: time + 1});
    assert.deepEqual([rebased.state, rebased.revision, rebased.baseRevision, rebased.reviewedBy, rebased.publishAt],
        ['draft', 5, 8, null, null]);
    assert.throws(() => transitionProposal(rebased, publisher, {type: 'apply', expectedRevision: 4},
        {...context, currentBaseRevision: 8, now: time + 100}), {code: 'REVISION_CONFLICT'});
    assert.equal(job.baseRevision, 7);
});

test('publisher can apply an approved proposal or a due schedule with live scope and base checks', () => {
    const proposal = approved();
    const schedule: ProposalCommand = {type: 'schedule', expectedRevision: 3, publishAt: time + 100};
    assert.throws(() => transitionProposal(proposal, reviewer, schedule, context), {code: 'FORBIDDEN'});
    assert.throws(() => transitionProposal(proposal, {...publisher, id: author.id}, schedule, context), {code: 'FORBIDDEN'});
    assert.throws(() => transitionProposal(proposal, publisher, {...schedule, publishAt: time}, context), {code: 'INVALID_INPUT'});
    assert.equal(transitionProposal(proposal, publisher, {type: 'apply', expectedRevision: 3}, context).state, 'applied');
    const scheduled = transitionProposal(proposal, publisher, schedule, context);
    const apply: ProposalCommand = {type: 'apply', expectedRevision: 4};
    assert.throws(() => transitionProposal(scheduled, publisher, apply, {...context, now: time + 99}), {code: 'NOT_DUE'});
    assert.throws(() => transitionProposal(scheduled, publisher, apply,
        {...context, now: time + 100, currentBaseRevision: 9}), {code: 'BASE_CHANGED'});
    assert.throws(() => transitionProposal(scheduled, publisher, apply,
        {...context, now: time + 100, author: {...author, status: 'revoked'}}), {code: 'FORBIDDEN'});
    assert.equal(transitionProposal(scheduled, publisher, apply, {...context, now: time + 100}).state, 'applied');
});

test('rebase rejects a payload prepared for a different target revision', () => {
    const proposal = submitted();
    const command = {type: 'rebase' as const, expectedRevision: 2, expectedBaseRevision: 8, change};
    assert.throws(() => transitionProposal(proposal, author, command, {...context, currentBaseRevision: 9}),
        {code: 'BASE_CHANGED'});
    assert.equal(transitionProposal(proposal, author, command, {...context, currentBaseRevision: 8}).baseRevision, 8);
});

const subjectId = '8f8096a4-68b2-4b58-8059-0f9bc12a9824';
const memberRef = 'cb2f0635-73e8-4898-9230-4d629106926a';
const identity = {...site, programId: 'airport-lounge', subjectId};
const grant = {type: 'grant' as const, identity, memberRef, expiresAt: time + 100, expectedRevision: 0};

test('membership eligibility requires scoped, unexpired consent and never exposes the member reference', () => {
    const consent = changeMembershipConsent(null, grant, time);
    assert.equal(consent.status, 'granted');
    assert.equal(consent.revision, 1);
    assert.deepEqual(membershipEligibility(consent, identity, time), {eligible: true});
    assert.deepEqual(membershipEligibility(consent, identity, time + 100), {eligible: false, reason: 'expired'});
    assert.deepEqual(membershipEligibility(consent, identity, time - 1), {eligible: false, reason: 'not-yet-valid'});
    for (const target of [{...identity, partnerId: 'other'}, {...identity, siteId: 'wrong'},
        {...identity, subjectId: memberRef}, {...identity, programId: 'other'}]) {
        assert.deepEqual(membershipEligibility(consent, target, time), {eligible: false, reason: 'no-consent'});
    }
    assert.throws(() => changeMembershipConsent(null, {...grant, memberRef: 'guest@example.com'}, time),
        {code: 'INVALID_INPUT'});
    assert.throws(() => changeMembershipConsent(null, {...grant, expiresAt: time}, time),
        {code: 'INVALID_INPUT'});
    const enriched = {...grant, identity: {...identity, email: 'private@example.com'}, phone: '0123'};
    assert.deepEqual(changeMembershipConsent(null, enriched, time), consent);
});

test('membership revocation removes the reference, protects CAS and permits a new explicit grant', () => {
    const consent = changeMembershipConsent(null, grant, time);
    const revoke = {type: 'revoke' as const, identity, expectedRevision: 1};
    assert.throws(() => changeMembershipConsent(consent, {...revoke, expectedRevision: 0}, time), {code: 'REVISION_CONFLICT'});
    assert.throws(() => changeMembershipConsent(consent, {...revoke, identity: {...identity, partnerId: 'wrong'}}, time),
        {code: 'FORBIDDEN'});
    const revoked = changeMembershipConsent(consent, revoke, time + 1);
    assert.equal(revoked.status, 'revoked');
    assert.equal(revoked.memberRef, null);
    assert.equal(revoked.expiresAt, null);
    assert.deepEqual(membershipEligibility(revoked, identity, time + 1), {eligible: false, reason: 'no-consent'});
    const storedWithExtraField = {...revoked, email: 'private@example.com'};
    assert.deepEqual(changeMembershipConsent(storedWithExtraField, {...revoke, expectedRevision: 2}, time + 2), revoked);
    const renewed = changeMembershipConsent(revoked, {...grant, expectedRevision: 2}, time + 10);
    assert.equal(renewed.revision, 3);
    assert.deepEqual(membershipEligibility(renewed, identity, time + 10), {eligible: true});
});

const recipient = {siteId: site.siteId, subjectId};
const preference: NotificationPreference = {
    ...recipient, optedIn: true, channels: ['push', 'email'], flightContext: false
};
const candidate: NotificationCandidate = {
    ...recipient, eventId: 'offer-1', channel: 'push', expiresAt: time + 100
};
const policy = {maxAttempts: 1, windowMs: 60};

test('notification decisions respect scoped opt-ins, opted-out channels, flight consent and time boundaries', () => {
    for (const consent of [null, {...preference, optedIn: false}, {...preference, subjectId: memberRef},
        {...preference, siteId: 'other'}, {...preference, expiresAt: time}]) {
        assert.deepEqual(decideNotification(candidate, consent, [], policy, time),
            {allowed: false, reason: 'no-consent'});
    }
    assert.deepEqual(decideNotification(candidate, {...preference, channels: ['email']}, [], policy, time),
        {allowed: false, reason: 'channel-disabled'});
    assert.deepEqual(decideNotification({...candidate, requiresFlightContext: true}, preference, [], policy, time),
        {allowed: false, reason: 'flight-context-denied'});
    assert.equal(decideNotification({...candidate, requiresFlightContext: true}, {...preference, flightContext: true},
        [], policy, time).allowed, true);
    assert.deepEqual(decideNotification({...candidate, startsAt: time + 1}, preference, [], policy, time),
        {allowed: false, reason: 'not-yet-valid'});
    assert.deepEqual(decideNotification(candidate, preference, [], policy, time + 100), {allowed: false, reason: 'expired'});
});

test('notification reservations deduplicate each channel and count attempts across channels for the recipient', () => {
    const input = {...candidate, email: 'private@example.com'};
    const first = decideNotification(input, preference, [], policy, time);
    assert(first.allowed);
    assert.deepEqual(first.reservation, {...recipient, eventId: 'offer-1', channel: 'push',
        reservedAt: time, expiresAt: candidate.expiresAt});
    const history = [first.reservation];
    assert.deepEqual(decideNotification(candidate, preference, history, policy, time + 61),
        {allowed: false, reason: 'duplicate'});
    const next = {...candidate, channel: 'email' as const};
    assert.deepEqual(decideNotification(next, preference, history, policy, time + 59),
        {allowed: false, reason: 'rate-limited'});
    assert.equal(decideNotification(next, preference, history, policy, time + 60).allowed, true);
    assert.equal(decideNotification(candidate, preference, [{...first.reservation, siteId: 'other'},
        {...first.reservation, subjectId: memberRef}], policy, time).allowed, true);
    assert.deepEqual(decideNotification(candidate, preference, [], {...policy, maxAttempts: 0}, time),
        {allowed: false, reason: 'rate-limited'});
    assert.throws(() => decideNotification({...candidate, expiresAt: Infinity}, preference, [], policy, time),
        {code: 'INVALID_INPUT'});
});
