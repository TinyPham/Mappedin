import type { ServiceAction, ServiceChannel } from './services';

export type BookingStatus = 'pending' | 'confirmed' | 'failed' | 'cancelled' | 'expired';
export type BookingScope = Readonly<{ siteId: string; channel: ServiceChannel; subjectId: string }>;
export type BookingIntentInput = Readonly<{
    id: string;
    scope: BookingScope;
    serviceId: string;
    actionKey: string;
    idempotencyKey: string;
    expiresAt: number;
}>;

export type BookingHandoffPolicy = Readonly<{
    service: Readonly<{ id: string; siteId: string; value: {
        active: boolean;
        channels: readonly ServiceChannel[];
        actions: readonly ServiceAction[];
    } }>;
    /** Canonical URL origins from trusted configuration. */
    allowedOrigins: readonly string[];
}>;

export type BookingOutcome = Readonly<{
    intentId: string;
    eventId: string;
    status: 'confirmed' | 'failed' | 'cancelled';
    observedAt: number;
    reference?: string;
}>;

export type BookingIntent = BookingIntentInput & Readonly<{
    fixture?: true;
    status: BookingStatus;
    createdAt: number;
    updatedAt: number;
    handoffAt?: number;
    providerReference?: string;
    lastOutcome?: Readonly<Omit<BookingOutcome, 'intentId' | 'reference'>>;
}>;

type BookingErrorCode = 'INVALID_BOOKING' | 'BOOKING_SCOPE_MISMATCH' | 'BOOKING_IDEMPOTENCY_CONFLICT'
    | 'BOOKING_HANDOFF_UNAVAILABLE' | 'BOOKING_STATE_CONFLICT' | 'BOOKING_FIXTURE_REQUIRED';

export class BookingError extends Error {
    constructor(readonly code: BookingErrorCode, message: string) {
        super(message);
        this.name = 'BookingError';
    }
}

function validKey(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 160 && value.trim().length > 0
        && value === value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
}

function validTime(value: number): boolean {
    return Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}

function checkScope(owner: BookingScope, caller: BookingScope) {
    if (owner.siteId !== caller.siteId || owner.channel !== caller.channel || owner.subjectId !== caller.subjectId) {
        throw new BookingError('BOOKING_SCOPE_MISMATCH', 'Yêu cầu đặt chỗ nằm ngoài phạm vi truy cập.');
    }
}

function handoffUrl(intent: BookingIntentInput, { service, allowedOrigins }: BookingHandoffPolicy): string {
    const action = service.id === intent.serviceId && service.siteId === intent.scope.siteId && service.value.active
        && service.value.channels.includes(intent.scope.channel)
        ? service.value.actions.find(row => row.key === intent.actionKey && row.kind === 'external-booking') : undefined;
    const url = action?.url;
    if (url && /^https:\/\/[^/?#@]+(?=[/?#]|$)/i.test(url) && !/[\s\\\u0000-\u001f\u007f]/u.test(url)) {
        try {
            if (allowedOrigins.includes(new URL(url).origin)) return url;
        } catch { /* The invalid URL is reported as unavailable below. */ }
    }
    throw new BookingError('BOOKING_HANDOFF_UNAVAILABLE', 'Chưa có liên kết đặt chỗ được phép cho dịch vụ này.');
}

/**
 * `previous` is the record found by the caller's unique scope and idempotency key.
 * All times are Unix milliseconds supplied by the caller.
 */
export function createBookingIntent(
    input: BookingIntentInput, policy: BookingHandoffPolicy, now: number, previous?: BookingIntent,
): BookingIntent {
    const { id, scope, serviceId, actionKey, idempotencyKey, expiresAt } = input;
    if (!validTime(now) || ![id, scope.siteId, scope.subjectId, serviceId, actionKey, idempotencyKey].every(validKey)
        || !['web', 'kiosk', 'mobile'].includes(scope.channel)) {
        throw new BookingError('INVALID_BOOKING', 'Yêu cầu đặt chỗ không hợp lệ.');
    }
    if (previous) {
        checkScope(previous.scope, scope);
        if (previous.idempotencyKey !== idempotencyKey || previous.serviceId !== serviceId || previous.actionKey !== actionKey) {
            throw new BookingError('BOOKING_IDEMPOTENCY_CONFLICT', 'Mã yêu cầu đã được dùng cho một thao tác khác.');
        }
        return previous;
    }
    if (!validTime(expiresAt) || expiresAt <= now) {
        throw new BookingError('INVALID_BOOKING', 'Thời điểm hết hạn phải sau thời điểm tạo yêu cầu.');
    }
    const url = handoffUrl(input, policy);
    const fixture = new URL(url).hostname.toLowerCase().endsWith('.test');
    return { id, scope: { siteId: scope.siteId, channel: scope.channel, subjectId: scope.subjectId }, serviceId,
        actionKey, idempotencyKey, expiresAt, status: 'pending', createdAt: now, updatedAt: now,
        ...(fixture && {fixture: true as const}) };
}

export function expireBookingIntent(intent: BookingIntent, now: number): BookingIntent {
    if (!validTime(now) || now < intent.updatedAt) {
        throw new BookingError('INVALID_BOOKING', 'Thời điểm xử lý yêu cầu đặt chỗ không hợp lệ.');
    }
    return intent.status === 'pending' && now >= intent.expiresAt ? { ...intent, status: 'expired', updatedAt: now } : intent;
}

/** Returns a partner link for a pending intent and records the first handoff time. */
export function handoffBookingIntent(intent: BookingIntent, scope: BookingScope, policy: BookingHandoffPolicy, now: number) {
    checkScope(intent.scope, scope);
    const current = expireBookingIntent(intent, now);
    if (current.status !== 'pending') return { intent: current, url: null };
    const url = handoffUrl(current, policy);
    // A published link may change between idempotent requests. Never retain fixture
    // eligibility after a handoff to a non-fixture origin.
    const eligible = current.fixture && new URL(url).hostname.toLowerCase().endsWith('.test');
    const next = current.fixture && !eligible ? {...current, fixture: undefined, updatedAt: now} : current;
    return { intent: next.handoffAt === undefined ? { ...next, handoffAt: now, updatedAt: now } : next, url };
}

export function cancelBookingIntent(intent: BookingIntent, scope: BookingScope, now: number): BookingIntent {
    checkScope(intent.scope, scope);
    const current = expireBookingIntent(intent, now);
    if (current.status === 'confirmed') {
        throw new BookingError('BOOKING_STATE_CONFLICT', 'Đối tác cần xác nhận việc hủy đặt chỗ.');
    }
    return current.status === 'pending' ? { ...current, status: 'cancelled', updatedAt: now } : current;
}

/** Applies an outcome that the caller has authenticated as coming from the authoritative partner. */
export function applyBookingOutcome(intent: BookingIntent, scope: BookingScope, outcome: BookingOutcome, now: number): BookingIntent {
    checkScope(intent.scope, scope);
    const current = expireBookingIntent(intent, now);
    const { intentId, eventId, status, observedAt, reference } = outcome;
    if (intentId !== current.id || !validKey(eventId) || !validTime(observedAt) || observedAt > now
        || !['confirmed', 'failed', 'cancelled'].includes(status)
        || ((reference !== undefined || status === 'confirmed') && !validKey(reference))) {
        throw new BookingError('INVALID_BOOKING', 'Kết quả đặt chỗ không hợp lệ.');
    }

    const last = current.lastOutcome;
    if (last?.eventId === eventId) {
        if (last.status !== status || last.observedAt !== observedAt
            || (current.providerReference !== undefined && reference !== current.providerReference)) {
            throw new BookingError('BOOKING_IDEMPOTENCY_CONFLICT', 'Mã kết quả đã được dùng cho dữ liệu khác.');
        }
        return current;
    }
    if (current.handoffAt === undefined || observedAt < current.handoffAt || (last && observedAt < last.observedAt)) return current;

    if (current.status === 'confirmed') {
        if (status !== 'cancelled') return current;
        if (reference !== current.providerReference) {
            throw new BookingError('BOOKING_STATE_CONFLICT', 'Mã tham chiếu hủy không khớp với đặt chỗ đã xác nhận.');
        }
    } else if ((current.status !== 'pending' && current.status !== 'expired') || observedAt >= current.expiresAt) {
        return current;
    }

    return { ...current, status, updatedAt: now, lastOutcome: { eventId, observedAt, status },
        ...(status === 'confirmed' && { providerReference: reference }) };
}
