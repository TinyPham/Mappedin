const MAX_COUNT = 1_000_000;
const MAX_RATE_MINOR = 1_000_000_000_000;
const instantPattern = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

const extraParkingStates = ['reserved', 'unavailable', 'unknown'] as const;
export type ParkingAvailabilityData = { total: number; occupied: number; available: number } &
    Partial<Record<typeof extraParkingStates[number], number>>;
type HotelCancellation = { policy: 'non-refundable' } | { policy: 'free-until'; deadline: string };
type HotelQuote = {
    rateMinor: number; currency: string; rateBasis?: 'night' | 'stay'; taxes?: 'included' | 'excluded';
    rateExpiresAt?: string; cancellation?: HotelCancellation;
};
export type HotelAvailabilityData = {
    checkIn: string; checkOut: string; availableRooms: number;
} & (HotelQuote | Partial<Record<keyof HotelQuote, never>>);

type AvailabilityEnvelope = {
    providerId: string; eventId: string; serviceId: string; resourceKey: string; sequence: number; observedAt: string;
};
export type ParkingAvailabilityEvent = AvailabilityEnvelope & { kind: 'parking'; data: ParkingAvailabilityData };
export type HotelAvailabilityEvent = AvailabilityEnvelope & { kind: 'hotel'; data: HotelAvailabilityData };
export type AvailabilityEvent = ParkingAvailabilityEvent | HotelAvailabilityEvent;

export type AvailabilityDecision =
    | { decision: 'newer'; accept: true }
    | { decision: 'gap'; accept: true; missingSequences: number }
    | { decision: 'duplicate' | 'conflict' | 'out-of-order'; accept: false };

type PublicObservation = Pick<AvailabilityEnvelope, 'serviceId' | 'resourceKey' | 'observedAt'>;
export type PublicAvailability =
    | { status: 'unknown' }
    | (PublicObservation & { status: 'stale'; kind: AvailabilityEvent['kind'] })
    | (PublicObservation & { status: 'fresh' } & (
        { kind: 'parking'; data: ParkingAvailabilityData } | { kind: 'hotel'; data: HotelAvailabilityData; rateStatus?: 'stale' }
    ));

export type ParkingResourceRef = { key: string; parentKey?: string; kind?: string; capacity?: number };
export type ParkingAggregate = { status: 'unknown' } |
    { status: 'fresh' | 'partial'; data: ParkingAvailabilityData; resourceKeys: string[] };
export type ParkingAvailabilityProjection = {
    total: ParkingAggregate;
    groups: (ParkingAggregate & { resourceKey: string })[];
};

export class AvailabilityValidationError extends Error {
    readonly status = 400;
    readonly code = 'INVALID_AVAILABILITY_EVENT';
}

function invalid(message: string): never {
    throw new AvailabilityValidationError(message);
}

function record(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
    if (value === null || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
        Object.keys(value).some(key => !keys.includes(key))) invalid(`${label} có định dạng hoặc trường dữ liệu không hợp lệ.`);
    return value as Record<string, unknown>;
}

function identifier(value: unknown, label: string): string {
    if (typeof value !== 'string' || !value || value.length > 160 || /[\s\u0000-\u001f\u007f]/u.test(value)) {
        invalid(`${label} phải là mã có từ 1 đến 160 ký tự và không chứa khoảng trắng.`);
    }
    return value;
}

function integer(value: unknown, max: number, label: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
        invalid(`${label} phải là số nguyên từ 0 đến ${max}.`);
    }
    return value === 0 ? 0 : value;
}

function isCalendarDate(value: unknown): value is string {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
    const time = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

function instant(value: unknown): string {
    if (typeof value !== 'string' || !isCalendarDate(instantPattern.exec(value)?.[1])) {
        invalid('Thời điểm quan sát phải có ngày, giờ và múi giờ hợp lệ.');
    }
    const time = Date.parse(value);
    if (!Number.isFinite(time)) invalid('Thời điểm quan sát không hợp lệ.');
    const utc = new Date(time).toISOString();
    if (!/^\d{4}-/.test(utc) || utc.startsWith('0000')) invalid('Thời điểm quan sát nằm ngoài phạm vi hỗ trợ.');
    return utc;
}

function parkingData(value: unknown): ParkingAvailabilityData {
    const data = record(value, ['total', 'occupied', 'available', ...extraParkingStates], 'Sức chứa bãi đỗ xe');
    const total = integer(data.total, MAX_COUNT, 'Tổng số chỗ đỗ xe');
    const occupied = integer(data.occupied, MAX_COUNT, 'Số chỗ đã sử dụng');
    const available = integer(data.available, MAX_COUNT, 'Số chỗ còn trống');
    const counts: ParkingAvailabilityData = { total, occupied, available };
    let accounted = occupied + available;
    for (const state of extraParkingStates) {
        if (data[state] === undefined) continue;
        counts[state] = integer(data[state], MAX_COUNT, `Số chỗ (${state})`);
        accounted += counts[state];
    }
    if (accounted !== total) invalid('Tổng số chỗ phải bằng tổng các trạng thái chỗ đỗ riêng biệt.');
    return counts;
}

function hotelCancellation(value: unknown): HotelCancellation {
    const { policy, deadline } = record(value, ['policy', 'deadline'], 'Điều kiện hủy đặt phòng');
    if (policy === 'non-refundable' && deadline === undefined) return { policy };
    if (policy === 'free-until' && deadline !== undefined) return { policy, deadline: instant(deadline) };
    return invalid('Điều kiện hủy đặt phòng không hợp lệ.');
}

function hotelData(value: unknown): HotelAvailabilityData {
    const { checkIn, checkOut, availableRooms, rateMinor, currency, rateBasis, taxes, rateExpiresAt, cancellation } = record(value,
        ['checkIn', 'checkOut', 'availableRooms', 'rateMinor', 'currency', 'rateBasis', 'taxes', 'rateExpiresAt', 'cancellation'],
        'Tình trạng phòng khách sạn');
    if (!isCalendarDate(checkIn) || !isCalendarDate(checkOut) || checkOut <= checkIn) {
        invalid('Ngày trả phòng phải sau ngày nhận phòng. Ngày dùng định dạng YYYY-MM-DD.');
    }
    const stay = { checkIn, checkOut, availableRooms: integer(availableRooms, MAX_COUNT, 'Số phòng còn trống') };
    if ([rateMinor, currency, rateBasis, taxes, rateExpiresAt, cancellation].every(field => field === undefined)) return stay;
    if (typeof currency !== 'string' || !/^[a-z]{3}$/i.test(currency) || rateMinor === undefined) {
        invalid('Giá phòng cần có số tiền theo đơn vị nhỏ nhất và mã tiền tệ gồm ba chữ cái.');
    }
    const quote: HotelQuote = { rateMinor: integer(rateMinor, MAX_RATE_MINOR, 'Giá phòng'), currency: currency.toUpperCase() };
    if (rateBasis !== undefined) {
        if (rateBasis !== 'night' && rateBasis !== 'stay') invalid('Đơn vị giá phòng không hợp lệ.');
        quote.rateBasis = rateBasis;
    }
    if (taxes !== undefined) {
        if (taxes !== 'included' && taxes !== 'excluded') invalid('Trạng thái thuế của giá phòng không hợp lệ.');
        quote.taxes = taxes;
    }
    if (rateExpiresAt !== undefined) quote.rateExpiresAt = instant(rateExpiresAt);
    if (cancellation !== undefined) quote.cancellation = hotelCancellation(cancellation);
    return { ...stay, ...quote };
}

export function validateAvailabilityEvent(input: unknown): AvailabilityEvent {
    const row = record(input, ['providerId', 'eventId', 'serviceId', 'resourceKey', 'sequence', 'observedAt', 'kind', 'data'],
        'Sự kiện tình trạng dịch vụ');
    const envelope: AvailabilityEnvelope = {
        providerId: identifier(row.providerId, 'Mã nhà cung cấp'), eventId: identifier(row.eventId, 'Mã sự kiện'),
        serviceId: identifier(row.serviceId, 'Mã dịch vụ'), resourceKey: identifier(row.resourceKey, 'Mã tài nguyên'),
        sequence: integer(row.sequence, Number.MAX_SAFE_INTEGER, 'Số thứ tự sự kiện'), observedAt: instant(row.observedAt)
    };
    if (row.kind === 'parking') return { ...envelope, kind: row.kind, data: parkingData(row.data) };
    if (row.kind === 'hotel') return { ...envelope, kind: row.kind, data: hotelData(row.data) };
    return invalid('Loại sự kiện phải dành cho bãi đỗ xe hoặc khách sạn.');
}

function sameCounts(a: ParkingAvailabilityData, b: ParkingAvailabilityData): boolean {
    return a.total === b.total && a.occupied === b.occupied && a.available === b.available &&
        extraParkingStates.every(state => (a[state] ?? 0) === (b[state] ?? 0));
}

function sameObservation(a: AvailabilityEvent, b: AvailabilityEvent): boolean {
    if (a.sequence !== b.sequence || a.observedAt !== b.observedAt) return false;
    if (a.kind === 'parking' && b.kind === 'parking') return sameCounts(a.data, b.data);
    if (a.kind !== 'hotel' || b.kind !== 'hotel') return false;
    const left = a.data, right = b.data;
    const deadline = (data: HotelAvailabilityData) => data.cancellation?.policy === 'free-until' ? data.cancellation.deadline : undefined;
    return left.checkIn === right.checkIn && left.checkOut === right.checkOut && left.availableRooms === right.availableRooms &&
        left.rateMinor === right.rateMinor && left.currency === right.currency && left.rateBasis === right.rateBasis &&
        left.taxes === right.taxes && left.rateExpiresAt === right.rateExpiresAt &&
        left.cancellation?.policy === right.cancellation?.policy && deadline(left) === deadline(right);
}

/** Compares the latest accepted event in the same provider, service, resource and kind stream. */
export function decideAvailabilityEvent(previous: AvailabilityEvent | null | undefined, next: AvailabilityEvent): AvailabilityDecision {
    if (!previous) return { decision: 'newer', accept: true };
    if (previous.providerId !== next.providerId || previous.serviceId !== next.serviceId ||
        previous.resourceKey !== next.resourceKey || previous.kind !== next.kind) return { decision: 'conflict', accept: false };
    if (previous.eventId === next.eventId) {
        return { decision: sameObservation(previous, next) ? 'duplicate' : 'conflict', accept: false };
    }
    const distance = next.sequence - previous.sequence;
    if (distance === 0) return { decision: 'conflict', accept: false };
    if (distance < 0 || next.observedAt < previous.observedAt) return { decision: 'out-of-order', accept: false };
    // Every event carries a full snapshot, so a later sequence can replace the previous one across a gap.
    return distance === 1 ? { decision: 'newer', accept: true } : { decision: 'gap', accept: true, missingSequences: distance - 1 };
}

export function projectAvailability(event: AvailabilityEvent | null | undefined, now: Date | number, ttlMs: number): PublicAvailability {
    const nowMs = typeof now === 'number' ? now : now.getTime();
    if (!event || !Number.isSafeInteger(nowMs) || !Number.isSafeInteger(ttlMs) || ttlMs < 0) return { status: 'unknown' };
    const age = nowMs - Date.parse(event.observedAt);
    if (!Number.isFinite(age) || age < 0) return { status: 'unknown' };
    const { serviceId, resourceKey, observedAt, kind } = event;
    const observation = { serviceId, resourceKey, observedAt };
    if (age > ttlMs) return { status: 'stale', kind, ...observation };
    if (kind === 'parking') {
        const { total, occupied, available } = event.data;
        const data: ParkingAvailabilityData = { total, occupied, available };
        for (const state of extraParkingStates) if (event.data[state] !== undefined) data[state] = event.data[state];
        return { status: 'fresh', kind, ...observation, data };
    }
    const { checkIn, checkOut, availableRooms, rateMinor, currency, rateBasis, taxes, rateExpiresAt, cancellation } = event.data;
    const stay = { checkIn, checkOut, availableRooms };
    const publicReading = { status: 'fresh', kind, ...observation } as const;
    if (rateMinor === undefined) return { ...publicReading, data: stay };
    if (rateExpiresAt !== undefined && nowMs >= Date.parse(rateExpiresAt)) {
        return { ...publicReading, data: stay, rateStatus: 'stale' };
    }
    const quote: HotelQuote = { rateMinor, currency };
    if (rateBasis !== undefined) quote.rateBasis = rateBasis;
    if (taxes !== undefined) quote.taxes = taxes;
    if (rateExpiresAt !== undefined) quote.rateExpiresAt = rateExpiresAt;
    if (cancellation?.policy === 'free-until') quote.cancellation = { policy: cancellation.policy, deadline: cancellation.deadline };
    if (cancellation?.policy === 'non-refundable') quote.cancellation = { policy: cancellation.policy };
    return { ...publicReading, data: { ...stay, ...quote } };
}

type ParkingNode = { resource: ParkingResourceRef; children: ParkingNode[]; aggregate: ParkingAggregate };

function combineParking(nodes: readonly ParkingNode[], capacity = 0): ParkingAggregate {
    const data: ParkingAvailabilityData = { total: 0, occupied: 0, available: 0 };
    const resourceKeys: string[] = [];
    let complete = true;
    for (const { aggregate } of nodes) {
        complete &&= aggregate.status === 'fresh';
        if (aggregate.status === 'unknown') continue;
        const counts = aggregate.data;
        data.total += counts.total;
        data.occupied += counts.occupied;
        data.available += counts.available;
        for (const state of extraParkingStates) {
            if (counts[state] !== undefined) data[state] = (data[state] ?? 0) + counts[state];
        }
        for (const key of aggregate.resourceKeys) resourceKeys.push(key);
    }
    if (!resourceKeys.length) return { status: 'unknown' };
    return { status: complete && data.total >= capacity ? 'fresh' : 'partial', data, resourceKeys: resourceKeys.sort() };
}

/** Fresh direct observations are authoritative for their subtree. Floors and zones also get independent rollups. */
export function projectParkingAvailability(events: readonly ParkingAvailabilityEvent[], resources: readonly ParkingResourceRef[],
    now: Date | number, ttlMs: number): ParkingAvailabilityProjection {
    const unknown: ParkingAvailabilityProjection = { total: { status: 'unknown' }, groups: [] };
    const nodes = new Map<string, ParkingNode>();
    for (const resource of resources) nodes.set(resource.key, { resource, children: [], aggregate: { status: 'unknown' } });
    if (nodes.size !== resources.length) return unknown;
    const roots: ParkingNode[] = [];
    for (const node of nodes.values()) {
        const { parentKey } = node.resource;
        if (parentKey === undefined) roots.push(node);
        else {
            const parent = nodes.get(parentKey);
            if (!parent) return unknown;
            parent.children.push(node);
        }
    }

    const readings = new Map<string, { observedAt: string; data: ParkingAvailabilityData; conflict: boolean }>();
    const serviceId = events[0]?.serviceId;
    for (const event of events) {
        if (event.serviceId !== serviceId) return unknown;
        if (!nodes.has(event.resourceKey)) continue;
        const observation = projectAvailability(event, now, ttlMs);
        if (observation.status !== 'fresh' || observation.kind !== 'parking') continue;
        const { data, observedAt, resourceKey } = observation;
        const prior = readings.get(resourceKey);
        if (!prior || observedAt > prior.observedAt) readings.set(resourceKey, { observedAt, data, conflict: false });
        else if (observedAt === prior.observedAt && !sameCounts(data, prior.data)) prior.conflict = true;
    }

    const traversal = [...roots];
    for (let index = 0; index < traversal.length; index++) {
        for (const child of traversal[index].children) traversal.push(child);
    }
    if (traversal.length !== resources.length) return unknown;
    for (const node of traversal.reverse()) {
        const { key, capacity } = node.resource;
        const reading = readings.get(key);
        node.aggregate = reading && !reading.conflict
            ? { status: 'fresh', data: reading.data, resourceKeys: [key] }
            : combineParking(node.children, capacity);
    }
    const groups: ParkingAvailabilityProjection['groups'] = [];
    for (const { resource, aggregate } of nodes.values()) {
        if (resource.kind === 'floor' || resource.kind === 'zone') groups.push({ resourceKey: resource.key, ...aggregate });
    }
    return { total: combineParking(roots), groups };
}

export function aggregateParking(events: readonly ParkingAvailabilityEvent[], resources: readonly ParkingResourceRef[],
    now: Date | number, ttlMs: number): ParkingAggregate {
    return projectParkingAvailability(events, resources, now, ttlMs).total;
}
