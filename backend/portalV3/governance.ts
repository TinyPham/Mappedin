type GovernanceErrorCode = 'INVALID_INPUT' | 'FORBIDDEN' | 'REVISION_CONFLICT' | 'BASE_CHANGED' |
    'INVALID_TRANSITION' | 'NOT_DUE';

export class GovernanceError extends Error {
    readonly status: 400 | 403 | 409;

    constructor(readonly code: GovernanceErrorCode, message: string) {
        super(message);
        this.name = 'GovernanceError';
        this.status = code === 'INVALID_INPUT' ? 400 : code === 'FORBIDDEN' ? 403 : 409;
    }
}

function fail(code: GovernanceErrorCode, message: string): never {
    throw new GovernanceError(code, message);
}

function forbidden(): never {
    return fail('FORBIDDEN', 'Tài khoản không có quyền trong phạm vi này.');
}

function identifier(value: string): string {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
        fail('INVALID_INPUT', 'Mã định danh không hợp lệ.');
    }
    return value;
}

function opaqueId(value: string): string {
    if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value)) {
        fail('INVALID_INPUT', 'Tham chiếu hội viên hoặc người nhận phải là UUID ngẫu nhiên.');
    }
    return value.toLowerCase();
}

function wholeNumber(value: number, label: string): void {
    if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_INPUT', `${label} không hợp lệ.`);
}

function checkClock(now: number, updatedAt = 0): void {
    wholeNumber(now, 'Thời điểm xử lý');
    if (now < updatedAt) fail('INVALID_INPUT', 'Thời điểm xử lý phải từ lần cập nhật gần nhất trở đi.');
}

function checkRevision(actual: number, expected: number): void {
    wholeNumber(expected, 'Phiên bản dự kiến');
    if (actual !== expected) fail('REVISION_CONFLICT', 'Phiên bản đã thay đổi. Hãy đọc lại dữ liệu.');
}

function nextRevision(previous: number): number {
    const next = previous + 1;
    wholeNumber(next, 'Phiên bản mới');
    return next;
}

export type PartnerScope = Readonly<{siteId: string; partnerId: string}>;
export type PartnerPlace = PartnerScope & Readonly<{kind: 'place'; placeId: string}>;
export type PartnerAsset = PartnerScope & Readonly<{kind: 'asset'; assetId: string}>;
export type PartnerResource = PartnerPlace | PartnerAsset;
export type PartnerGrant = PartnerScope & Readonly<{placeIds: readonly string[]; assetIds: readonly string[]}>;

type PrincipalState = 'pending' | 'active' | 'revoked';
export type PartnerPrincipal = Readonly<{
    id: string;
    role: 'partner-editor';
    status: PrincipalState;
    grants: readonly PartnerGrant[];
}>;
export type StaffPrincipal = Readonly<{
    id: string;
    role: 'reviewer' | 'publisher';
    status: PrincipalState;
    siteIds: readonly string[];
}>;
export type GovernancePrincipal = PartnerPrincipal | StaffPrincipal;

/** Principals, assignments and resource owners must come from the caller's trusted records. */
export function canAccessPartnerResource(principal: GovernancePrincipal | null, resource: PartnerResource): boolean {
    if (principal?.role !== 'partner-editor' || principal.status !== 'active') return false;
    if (resource.kind !== 'place' && resource.kind !== 'asset') return false;
    return principal.grants.some(grant => grant.siteId === resource.siteId && grant.partnerId === resource.partnerId && (
        resource.kind === 'place' ? grant.placeIds.includes(resource.placeId) : grant.assetIds.includes(resource.assetId)
    ));
}

export type ProposalChange = Readonly<{
    kind: 'gallery' | 'opening-hours' | 'campaign';
    contentHash: string;
    assetIds: readonly string[];
}>;
export type ProposalState = 'draft' | 'submitted' | 'changes-requested' | 'rejected' | 'approved' | 'scheduled' | 'applied';
export type Proposal = Readonly<{
    id: string;
    target: PartnerPlace;
    authorId: string;
    change: ProposalChange;
    baseRevision: number;
    revision: number;
    state: ProposalState;
    reviewedBy: string | null;
    publishAt: number | null;
    updatedAt: number;
}>;
export type NewProposal = Readonly<{
    id: string;
    target: PartnerPlace;
    baseRevision: number;
    change: ProposalChange;
}>;
export type ProposalCommand = Readonly<{expectedRevision: number}> & (
    Readonly<{type: 'edit'; change: ProposalChange}> |
    Readonly<{type: 'rebase'; expectedBaseRevision: number; change: ProposalChange}> |
    Readonly<{type: 'submit' | 'request-changes' | 'reject' | 'approve' | 'apply'}> |
    Readonly<{type: 'schedule'; publishAt: number}>
);
export type ProposalContext = Readonly<{
    /** Epoch milliseconds from the caller's clock. */
    now: number;
    /** Current target revision read together with the proposal. */
    currentBaseRevision: number;
    /** Current verified author and grants, required for approval, scheduling and application. */
    author?: PartnerPrincipal | null;
}>;

function copyPlace(target: PartnerPlace): PartnerPlace {
    if (target.kind !== 'place') fail('INVALID_INPUT', 'Đề xuất phải thuộc về một địa điểm.');
    return {
        kind: 'place', siteId: identifier(target.siteId),
        partnerId: identifier(target.partnerId), placeId: identifier(target.placeId)
    };
}

function copyChange(change: ProposalChange): ProposalChange {
    if (!['gallery', 'opening-hours', 'campaign'].includes(change.kind) ||
        typeof change.contentHash !== 'string' || !/^[a-f0-9]{64}$/.test(change.contentHash) ||
        !Array.isArray(change.assetIds)) {
        fail('INVALID_INPUT', 'Cần loại thay đổi, SHA-256 và danh sách mã tài nguyên hợp lệ.');
    }
    return {
        kind: change.kind, contentHash: change.contentHash,
        assetIds: [...new Set(Array.from(change.assetIds, identifier))]
    };
}

function checkAssets(actor: GovernancePrincipal, {siteId, partnerId}: PartnerPlace, change: ProposalChange): void {
    if (change.assetIds.some(assetId => !canAccessPartnerResource(actor, {siteId, partnerId, kind: 'asset', assetId}))) {
        forbidden();
    }
}

/**
 * The caller validates the immutable payload for this exact target/kind and
 * derives the hash and complete asset list from that payload.
 */
export function createProposal(actor: GovernancePrincipal, input: NewProposal, now: number): Proposal {
    const target = copyPlace(input.target);
    if (!canAccessPartnerResource(actor, target)) forbidden();
    const change = copyChange(input.change);
    checkAssets(actor, target, change);
    wholeNumber(input.baseRevision, 'Phiên bản nội dung gốc');
    checkClock(now);
    return {
        id: identifier(input.id), target, change, baseRevision: input.baseRevision, authorId: identifier(actor.id),
        revision: 1, state: 'draft', reviewedBy: null, publishAt: null, updatedAt: now
    };
}

function checkStaff(role: StaffPrincipal['role'], actor: GovernancePrincipal, proposal: Proposal): void {
    if (actor.role !== role || actor.status !== 'active' || actor.id === proposal.authorId ||
        !actor.siteIds.includes(proposal.target.siteId)) forbidden();
}

function checkLiveAuthor(proposal: Proposal, author: PartnerPrincipal | null | undefined): void {
    if (!author || author.id !== proposal.authorId || !canAccessPartnerResource(author, proposal.target)) forbidden();
    checkAssets(author, proposal.target, proposal.change);
}

function checkState(proposal: Proposal, states: readonly ProposalState[]): void {
    if (!states.includes(proposal.state)) fail('INVALID_TRANSITION', 'Trạng thái đề xuất không cho phép thao tác này.');
}

function checkBase(proposal: Proposal, currentBaseRevision: number): void {
    if (proposal.baseRevision !== currentBaseRevision) fail('BASE_CHANGED', 'Nội dung gốc đã đổi. Hãy đối chiếu lại đề xuất.');
}

const editableStates: readonly ProposalState[] = ['draft', 'changes-requested'];
const rebaseableStates: readonly ProposalState[] = ['draft', 'changes-requested', 'submitted', 'approved', 'scheduled'];

/**
 * Returns the next record. Persist with proposal CAS. Applying also requires
 * atomic target CAS against currentBaseRevision and writing the verified payload.
 */
export function transitionProposal(
    proposal: Proposal, actor: GovernancePrincipal, command: ProposalCommand, context: ProposalContext
): Proposal {
    const {now, currentBaseRevision, author} = context;
    switch (command.type) {
        case 'edit':
        case 'submit':
        case 'rebase':
            if (actor.id !== proposal.authorId || !canAccessPartnerResource(actor, proposal.target)) forbidden();
            break;
        case 'request-changes':
        case 'reject':
        case 'approve':
            checkStaff('reviewer', actor, proposal);
            break;
        case 'schedule':
        case 'apply':
            checkStaff('publisher', actor, proposal);
            break;
        default:
            return fail('INVALID_INPUT', 'Thao tác với đề xuất không hợp lệ.');
    }
    checkRevision(proposal.revision, command.expectedRevision);
    checkClock(now, proposal.updatedAt);
    wholeNumber(currentBaseRevision, 'Phiên bản nội dung hiện tại');
    const next: Proposal = {
        id: proposal.id, authorId: proposal.authorId, target: copyPlace(proposal.target),
        change: copyChange(proposal.change), baseRevision: proposal.baseRevision, state: proposal.state,
        reviewedBy: proposal.reviewedBy, publishAt: proposal.publishAt,
        revision: nextRevision(proposal.revision), updatedAt: now
    };

    switch (command.type) {
        case 'edit':
        case 'rebase': {
            checkState(proposal, command.type === 'edit' ? editableStates : rebaseableStates);
            if (command.type === 'edit') {
                checkBase(proposal, currentBaseRevision);
            } else {
                wholeNumber(command.expectedBaseRevision, 'Phiên bản nội dung dùng để đối chiếu');
                if (currentBaseRevision !== command.expectedBaseRevision || currentBaseRevision <= proposal.baseRevision) {
                    fail('BASE_CHANGED', 'Đề xuất đối chiếu phải dựa trên phiên bản gốc mới nhất.');
                }
            }
            const change = copyChange(command.change);
            checkAssets(actor, next.target, change);
            return {...next, change, baseRevision: currentBaseRevision, state: 'draft', reviewedBy: null, publishAt: null};
        }
        case 'submit':
            checkState(proposal, editableStates);
            checkBase(proposal, currentBaseRevision);
            checkAssets(actor, next.target, next.change);
            return {...next, state: 'submitted', reviewedBy: null, publishAt: null};
        case 'request-changes':
        case 'reject':
            checkState(proposal, ['submitted']);
            return {...next, state: command.type === 'request-changes' ? 'changes-requested' : 'rejected',
                reviewedBy: identifier(actor.id)};
        case 'approve':
            checkState(proposal, ['submitted']);
            checkBase(proposal, currentBaseRevision);
            checkLiveAuthor(proposal, author);
            return {...next, state: 'approved', reviewedBy: identifier(actor.id)};
        case 'schedule':
            checkState(proposal, ['approved']);
            checkBase(proposal, currentBaseRevision);
            checkLiveAuthor(proposal, author);
            wholeNumber(command.publishAt, 'Thời điểm áp dụng');
            if (command.publishAt <= now) fail('INVALID_INPUT', 'Thời điểm lên lịch phải ở tương lai.');
            return {...next, state: 'scheduled', publishAt: command.publishAt};
        case 'apply':
            checkState(proposal, ['approved', 'scheduled']);
            checkBase(proposal, currentBaseRevision);
            checkLiveAuthor(proposal, author);
            if (proposal.state === 'scheduled' && (proposal.publishAt === null || now < proposal.publishAt)) {
                fail('NOT_DUE', 'Đề xuất chưa đến thời điểm áp dụng.');
            }
            return {...next, state: 'applied'};
    }
}

export type MembershipIdentity = PartnerScope & Readonly<{programId: string; subjectId: string}>;
type MembershipRecord = MembershipIdentity & Readonly<{revision: number; updatedAt: number}>;
export type MembershipConsent = MembershipRecord & (
    Readonly<{status: 'granted'; memberRef: string; expiresAt: number}> |
    Readonly<{status: 'revoked'; memberRef: null; expiresAt: null}>
);
export type MembershipCommand = Readonly<{identity: MembershipIdentity; expectedRevision: number}> & (
    Readonly<{type: 'grant'; memberRef: string; expiresAt: number}> | Readonly<{type: 'revoke'}>
);
export type MembershipEligibility = {eligible: true} |
    {eligible: false; reason: 'no-consent' | 'not-yet-valid' | 'expired'};

function copyMembershipIdentity(value: MembershipIdentity): MembershipIdentity {
    return {
        siteId: identifier(value.siteId), partnerId: identifier(value.partnerId),
        programId: identifier(value.programId), subjectId: opaqueId(value.subjectId)
    };
}

function sameMembership(left: MembershipIdentity, right: MembershipIdentity): boolean {
    return left.siteId === right.siteId && left.partnerId === right.partnerId &&
        left.programId === right.programId && left.subjectId === right.subjectId;
}

/** The caller supplies the verified subject and records only opaque UUID references. */
export function changeMembershipConsent(previous: MembershipConsent | null, command: MembershipCommand, now: number): MembershipConsent {
    const identity = copyMembershipIdentity(command.identity);
    if (previous && !sameMembership(previous, identity)) forbidden();
    checkRevision(previous?.revision ?? 0, command.expectedRevision);
    checkClock(now, previous?.updatedAt);
    switch (command.type) {
        case 'grant':
            wholeNumber(command.expiresAt, 'Thời điểm hết hạn');
            if (command.expiresAt <= now) fail('INVALID_INPUT', 'Thời điểm hết hạn phải ở tương lai.');
            return {...identity, status: 'granted', revision: nextRevision(previous?.revision ?? 0),
                updatedAt: now, memberRef: opaqueId(command.memberRef), expiresAt: command.expiresAt};
        case 'revoke':
            if (!previous) fail('INVALID_TRANSITION', 'Chưa có bản ghi đồng ý để thu hồi.');
            return {...identity, status: 'revoked', memberRef: null, expiresAt: null,
                revision: previous.status === 'revoked' ? previous.revision : nextRevision(previous.revision),
                updatedAt: previous.status === 'revoked' ? previous.updatedAt : now};
        default:
            return fail('INVALID_INPUT', 'Thao tác với đồng ý hội viên không hợp lệ.');
    }
}

export function membershipEligibility(
    consent: MembershipConsent | null, target: MembershipIdentity, now: number
): MembershipEligibility {
    checkClock(now);
    const identity = copyMembershipIdentity(target);
    if (consent?.status !== 'granted' || !sameMembership(consent, identity)) return {eligible: false, reason: 'no-consent'};
    if (now < consent.updatedAt) return {eligible: false, reason: 'not-yet-valid'};
    if (now >= consent.expiresAt) return {eligible: false, reason: 'expired'};
    return {eligible: true};
}

export type NotificationChannel = 'push' | 'email' | 'in-app';
/** Use the canonical lowercase UUID for a recipient when storing preferences or reservations. */
type NotificationRecipient = Readonly<{siteId: string; subjectId: string}>;
export type NotificationPreference = NotificationRecipient & Readonly<{
    optedIn: boolean;
    channels: readonly NotificationChannel[];
    flightContext: boolean;
    expiresAt?: number;
}>;
export type NotificationCandidate = NotificationRecipient & Readonly<{
    eventId: string;
    channel: NotificationChannel;
    startsAt?: number;
    /** Earliest expiry among the message and its underlying content. */
    expiresAt: number;
    requiresFlightContext?: boolean;
}>;
export type NotificationReservation = NotificationRecipient & Readonly<{
    eventId: string;
    channel: NotificationChannel;
    reservedAt: number;
    expiresAt: number;
}>;
export type NotificationRatePolicy = Readonly<{maxAttempts: number; windowMs: number}>;
type NotificationDenial = 'no-consent' | 'channel-disabled' | 'flight-context-denied' |
    'not-yet-valid' | 'expired' | 'duplicate' | 'rate-limited';
export type NotificationDecision = {allowed: true; reservation: NotificationReservation} |
    {allowed: false; reason: NotificationDenial};

function sameRecipient(left: NotificationRecipient, right: NotificationRecipient): boolean {
    return left.siteId === right.siteId && left.subjectId === right.subjectId;
}

/**
 * The caller atomically checks consent, deduplication and rate with the reservation.
 * Keep attempts in history through the rate window and event lifetime even if
 * delivery fails. A retry can reuse the reservation with a provider idempotency
 * key after rechecking consent and expiry.
 */
export function decideNotification(
    candidate: NotificationCandidate, preference: NotificationPreference | null,
    history: readonly NotificationReservation[], policy: NotificationRatePolicy, now: number
): NotificationDecision {
    checkClock(now);
    wholeNumber(policy.maxAttempts, 'Số lượt gửi tối đa');
    wholeNumber(policy.windowMs, 'Khoảng giới hạn gửi');
    if (!policy.windowMs) fail('INVALID_INPUT', 'Khoảng giới hạn gửi phải lớn hơn 0.');
    const {channel, expiresAt, startsAt, requiresFlightContext} = candidate;
    const siteId = identifier(candidate.siteId);
    const subjectId = opaqueId(candidate.subjectId);
    const eventId = identifier(candidate.eventId);
    const recipient = {siteId, subjectId};
    if (!['push', 'email', 'in-app'].includes(channel)) fail('INVALID_INPUT', 'Kênh gửi thông báo không hợp lệ.');
    wholeNumber(expiresAt, 'Thời điểm hết hạn');
    if (startsAt !== undefined) {
        wholeNumber(startsAt, 'Thời điểm bắt đầu');
        if (startsAt >= expiresAt) fail('INVALID_INPUT', 'Thời điểm hết hạn phải sau thời điểm bắt đầu.');
    }
    if (now >= expiresAt) return {allowed: false, reason: 'expired'};
    if (startsAt !== undefined && now < startsAt) return {allowed: false, reason: 'not-yet-valid'};
    if (preference?.optedIn !== true || !sameRecipient(preference, recipient)) return {allowed: false, reason: 'no-consent'};
    if (preference.expiresAt !== undefined) {
        wholeNumber(preference.expiresAt, 'Thời điểm hết hạn đồng ý');
        if (now >= preference.expiresAt) return {allowed: false, reason: 'no-consent'};
    }
    if (!preference.channels.includes(channel)) return {allowed: false, reason: 'channel-disabled'};
    if (requiresFlightContext && preference.flightContext !== true) return {allowed: false, reason: 'flight-context-denied'};

    let attempts = 0;
    for (const entry of history) {
        if (!sameRecipient(entry, recipient)) continue;
        if (entry.eventId === eventId && entry.channel === channel) return {allowed: false, reason: 'duplicate'};
        wholeNumber(entry.reservedAt, 'Thời điểm ghi nhận lượt gửi');
        // Count future records as well to avoid admitting extra sends when clocks disagree.
        if (entry.reservedAt > now - policy.windowMs) attempts++;
    }
    if (attempts >= policy.maxAttempts) return {allowed: false, reason: 'rate-limited'};
    return {allowed: true, reservation: {siteId, subjectId, eventId, channel, reservedAt: now, expiresAt}};
}
