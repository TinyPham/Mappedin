const resourceKinds = ['building', 'floor', 'zone', 'space', 'property', 'room-type', 'capacity'] as const;
const actionKinds = ['website', 'external-booking'] as const;
const serviceChannels = ['web', 'kiosk', 'mobile'] as const;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const timestamp = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export type ServiceChannel = typeof serviceChannels[number];
export type ServiceResource = {
    key: string;
    parentKey?: string;
    label: string;
    kind: typeof resourceKinds[number];
    floorId?: string;
    capacity?: number;
    parkingFeatures?: { evCharging?: boolean; accessible?: boolean };
    externalRef?: { providerKey: string; code: string };
};
export type ServiceAction = { key: string; kind: typeof actionKinds[number]; label: string; url: string };
export type ServiceOffer = { key: string; label: string; startsAt?: string; endsAt?: string; amountMinor?: number; currency?: string };
export type HotelDetails = { lobbyPlaceId?: string; amenities: string[] };
export type Service = {
    kind: string;
    names: Record<string, string>;
    descriptions?: Record<string, string>;
    placeIds: string[];
    resources: ServiceResource[];
    actions: ServiceAction[];
    offers?: ServiceOffer[];
    hotel?: HotelDetails;
    channels: ServiceChannel[];
    active: boolean;
};
export type PublicService = Omit<Service, 'resources'> & { resources: Omit<ServiceResource, 'externalRef'>[] };

export class ServiceValidationError extends Error {
    readonly status = 400;
    readonly code = 'INVALID_SERVICE';
}

function invalid(message: string): never {
    throw new ServiceValidationError(message);
}

function record(value: unknown, label: string, fields?: readonly string[]): Record<string, unknown> {
    if (value === null || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        invalid(`${label} phải là một đối tượng.`);
    }
    if (fields && Object.keys(value).some(key => !fields.includes(key))) invalid(`${label} có trường không được hỗ trợ.`);
    return value as Record<string, unknown>;
}

function list<T>(value: unknown, label: string, parse: (item: unknown) => T): T[] {
    if (!Array.isArray(value)) invalid(`${label} phải là một danh sách.`);
    return Array.from(value, parse);
}

function text(value: unknown, label: string): string {
    if (typeof value !== 'string' || !value.trim()) invalid(`${label} phải là văn bản có nội dung.`);
    return value.trim();
}

function member<T extends string>(value: unknown, values: readonly T[], label: string): T {
    if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) invalid(`${label} không hợp lệ.`);
    return value as T;
}

function identifier(value: unknown, label: string): string {
    const id = text(value, label);
    return uuid.test(id) ? id.toLowerCase() : id;
}

function nonnegativeInteger(value: unknown, label: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(`${label} phải là số nguyên không âm.`);
    return value;
}

function localized(value: unknown, label: string): Record<string, string> {
    const translations = new Map<string, string>();
    for (const [key, content] of Object.entries(record(value, label))) {
        const locale = key.toLowerCase() === 'vn' ? 'vi' : key.toLowerCase();
        if (locale.length > 35 || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(locale) || translations.has(locale)) {
            invalid(`${label} phải dùng mã ngôn ngữ hợp lệ và không trùng nhau.`);
        }
        translations.set(locale, text(content, label));
    }
    return Object.fromEntries(translations);
}

function validateResource(value: unknown): ServiceResource {
    const row = record(value, 'Tài nguyên', ['key', 'parentKey', 'label', 'kind', 'floorId', 'capacity', 'parkingFeatures', 'externalRef']);
    const resource: ServiceResource = {
        key: text(row.key, 'Mã tài nguyên'), label: text(row.label, 'Nhãn tài nguyên'),
        kind: member(row.kind, resourceKinds, 'Loại tài nguyên')
    };
    if (row.parentKey !== undefined) resource.parentKey = text(row.parentKey, 'Mã tài nguyên cha');
    if (row.floorId !== undefined) resource.floorId = identifier(row.floorId, 'Mã tầng');
    if (row.capacity !== undefined) resource.capacity = nonnegativeInteger(row.capacity, 'Sức chứa');
    if (row.parkingFeatures !== undefined) {
        const { evCharging, accessible } = record(row.parkingFeatures, 'Tiện ích đỗ xe', ['evCharging', 'accessible']);
        if ((evCharging !== undefined && typeof evCharging !== 'boolean') || (accessible !== undefined && typeof accessible !== 'boolean')) {
            invalid('Tiện ích đỗ xe phải là giá trị bật hoặc tắt.');
        }
        const features: ServiceResource['parkingFeatures'] = {};
        if (typeof evCharging === 'boolean') features.evCharging = evCharging;
        if (typeof accessible === 'boolean') features.accessible = accessible;
        resource.parkingFeatures = features;
    }
    if (row.externalRef !== undefined) {
        const external = record(row.externalRef, 'Tham chiếu nhà cung cấp', ['providerKey', 'code']);
        resource.externalRef = { providerKey: text(external.providerKey, 'Mã nhà cung cấp'), code: text(external.code, 'Mã tham chiếu') };
    }
    return resource;
}

function indexByKey<T extends { key: string }>(items: T[], label: string): Map<string, T> {
    const byKey = new Map(items.map(item => [item.key, item]));
    if (byKey.size !== items.length) invalid(`${label} có mã trùng nhau.`);
    return byKey;
}

function verifyHierarchy(resources: ServiceResource[]) {
    const byKey = indexByKey(resources, 'Danh sách tài nguyên');
    const checked = new Set<string>();
    for (const resource of resources) {
        const path = new Set<string>();
        let cursor: ServiceResource | undefined = resource;
        while (cursor && !checked.has(cursor.key)) {
            if (path.has(cursor.key)) invalid('Quan hệ cha con của tài nguyên tạo thành vòng lặp.');
            path.add(cursor.key);
            if (cursor.parentKey === undefined) break;
            cursor = byKey.get(cursor.parentKey);
            if (!cursor) invalid('Không tìm thấy tài nguyên cha trong dịch vụ.');
        }
        for (const key of path) checked.add(key);
    }
}

function validateAction(value: unknown): ServiceAction {
    const row = record(value, 'Thao tác', ['key', 'kind', 'label', 'url']);
    const url = text(row.url, 'Đường dẫn thao tác');
    const authority = /^https:\/\/([^/?#]+)/i.exec(url)?.[1];
    const error = 'Đường dẫn thao tác phải là địa chỉ HTTPS đầy đủ và không chứa thông tin đăng nhập.';
    if (!authority || authority.includes('@') || /[\s\\\u0000-\u001f\u007f]/u.test(url)) invalid(error);
    try { new URL(url); } catch { invalid(error); }
    return { key: text(row.key, 'Mã thao tác'), kind: member(row.kind, actionKinds, 'Loại thao tác'),
        label: text(row.label, 'Nhãn thao tác'), url };
}

function instant(value: unknown, label: string): string {
    const input = text(value, label);
    const day = timestamp.exec(input)?.[1];
    const date = new Date(`${day}T00:00:00Z`);
    const time = Date.parse(input);
    if (!day || day.startsWith('0000') || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day ||
        !Number.isFinite(time)) invalid(`${label} phải có ngày, giờ và múi giờ hợp lệ.`);
    const utc = new Date(time).toISOString();
    if (!/^\d{4}-/.test(utc) || utc.startsWith('0000')) invalid(`${label} nằm ngoài phạm vi hỗ trợ.`);
    return utc;
}

function validateOffer(value: unknown): ServiceOffer {
    const row = record(value, 'Ưu đãi', ['key', 'label', 'startsAt', 'endsAt', 'amountMinor', 'currency']);
    const offer: ServiceOffer = { key: text(row.key, 'Mã ưu đãi'), label: text(row.label, 'Nhãn ưu đãi') };
    if (row.startsAt !== undefined) offer.startsAt = instant(row.startsAt, 'Thời điểm bắt đầu');
    if (row.endsAt !== undefined) offer.endsAt = instant(row.endsAt, 'Thời điểm kết thúc');
    if (offer.startsAt && offer.endsAt && offer.startsAt >= offer.endsAt) invalid('Ưu đãi phải kết thúc sau khi bắt đầu.');
    if (row.amountMinor !== undefined) offer.amountMinor = nonnegativeInteger(row.amountMinor, 'Số tiền theo đơn vị nhỏ nhất');
    if (row.currency !== undefined) {
        const currency = text(row.currency, 'Mã tiền tệ');
        if (!/^[a-z]{3}$/i.test(currency)) invalid('Mã tiền tệ phải có ba chữ cái.');
        offer.currency = currency.toUpperCase();
    }
    return offer;
}

function validateHotel(value: unknown, placeIds: string[]): HotelDetails {
    const row = record(value, 'Thông tin khách sạn', ['lobbyPlaceId', 'amenities']);
    const amenities = row.amenities === undefined ? [] : row.amenities;
    if (!Array.isArray(amenities) || amenities.length > 24) invalid('Chỉ hỗ trợ tối đa 24 tiện nghi khách sạn.');
    const labels = list(amenities, 'Tiện nghi khách sạn', value => {
        const label = text(value, 'Tiện nghi khách sạn');
        if (label.length > 96 || /[\u0000-\u001f\u007f]/u.test(label)) invalid('Tên tiện nghi không hợp lệ.');
        return label;
    });
    const hotel: HotelDetails = { amenities: [...new Set(labels)] };
    if (row.lobbyPlaceId !== undefined) {
        const lobby = identifier(row.lobbyPlaceId, 'Mã sảnh khách sạn');
        if (!uuid.test(lobby) || !placeIds.includes(lobby)) invalid('Sảnh khách sạn phải thuộc các địa điểm đã liên kết.');
        hotel.lobbyPlaceId = lobby;
    }
    return hotel;
}

export function validateService(input: unknown): Service {
    const row = record(input, 'Dịch vụ', ['kind', 'names', 'descriptions', 'placeIds', 'resources', 'actions', 'offers', 'channels', 'active', 'hotel']);
    const kind = text(row.kind, 'Loại dịch vụ');
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(kind)) invalid('Loại dịch vụ phải dùng chữ thường, số và dấu gạch ngang.');
    const names = localized(row.names, 'Tên dịch vụ');
    if (!Object.keys(names).length) invalid('Cần tên dịch vụ bằng ít nhất một ngôn ngữ.');
    const channels = [...new Set(list(row.channels, 'Danh sách kênh', value => member(value, serviceChannels, 'Kênh hiển thị')))];
    if (!channels.length) invalid('Cần ít nhất một kênh hiển thị.');
    if (typeof row.active !== 'boolean') invalid('Trạng thái hoạt động phải là giá trị bật hoặc tắt.');
    const resources = list(row.resources, 'Danh sách tài nguyên', validateResource);
    verifyHierarchy(resources);
    const actions = list(row.actions, 'Danh sách thao tác', validateAction);
    indexByKey(actions, 'Danh sách thao tác');
    const service: Service = { kind, names, placeIds: [...new Set(list(row.placeIds, 'Danh sách địa điểm',
        value => identifier(value, 'Mã địa điểm')))], resources, actions, channels, active: row.active };
    if (row.descriptions !== undefined) service.descriptions = localized(row.descriptions, 'Mô tả dịch vụ');
    if (row.offers !== undefined) {
        service.offers = list(row.offers, 'Danh sách ưu đãi', validateOffer);
        indexByKey(service.offers, 'Danh sách ưu đãi');
    }
    if (row.hotel !== undefined) {
        if (kind !== 'hotel') invalid('Chỉ khách sạn có thông tin sảnh và tiện nghi.');
        service.hotel = validateHotel(row.hotel, service.placeIds);
    }
    return service;
}

export function projectService(service: Service): PublicService {
    const { kind, names, descriptions, placeIds, resources, actions, offers, hotel, channels, active } = service;
    return { kind, names: { ...names }, ...(descriptions && { descriptions: { ...descriptions } }),
        placeIds: [...placeIds], resources: resources.map(({ key, parentKey, label, kind, floorId, capacity, parkingFeatures }) => ({
            key, label, kind, ...(parentKey !== undefined && { parentKey }), ...(floorId !== undefined && { floorId }),
            ...(capacity !== undefined && { capacity }), ...(parkingFeatures && { parkingFeatures: {
                ...(parkingFeatures.evCharging !== undefined && { evCharging: parkingFeatures.evCharging }),
                ...(parkingFeatures.accessible !== undefined && { accessible: parkingFeatures.accessible })
            } })
        })), actions: actions.map(({ key, kind, label, url }) => ({ key, kind, label, url })),
        ...(offers && { offers: offers.map(({ key, label, startsAt, endsAt, amountMinor, currency }) => ({
            key, label, ...(startsAt !== undefined && { startsAt }), ...(endsAt !== undefined && { endsAt }),
            ...(amountMinor !== undefined && { amountMinor }), ...(currency !== undefined && { currency })
        })) }), ...(hotel && { hotel: { amenities: [...hotel.amenities],
            ...(hotel.lobbyPlaceId && { lobbyPlaceId: hotel.lobbyPlaceId }) } }), channels: [...channels], active };
}
