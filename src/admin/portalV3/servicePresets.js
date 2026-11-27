/** @typedef {'building'|'floor'|'zone'|'space'|'property'|'room-type'|'capacity'} ResourceKind */
/** @typedef {{key: string, label: string, kind: ResourceKind, parentKey?: string}} ResourceTemplate */

/** @param {string} key @param {ResourceKind} kind @param {string} label @param {string} [parentKey] */
function resource(key, kind, label, parentKey) {
    return Object.freeze({ key, kind, label, ...(parentKey && { parentKey }) });
}

/** @param {string} kind @param {string} label @param {string} resourceHint @param {ResourceTemplate[]} resources */
function preset(kind, label, resourceHint, resources) {
    return Object.freeze({ kind, label, resourceHint, resources: Object.freeze(resources) });
}

export const SERVICE_PRESETS = Object.freeze([
    preset('parking', 'Bãi đỗ xe', 'Tổ chức theo nhà xe, tầng, khu đỗ và ô đỗ. Sức chứa tính theo số ô đỗ.', [
        resource('garage', 'building', 'Nhà xe'), resource('floor', 'floor', 'Tầng đỗ xe', 'garage'),
        resource('zone', 'zone', 'Khu đỗ xe', 'floor'), resource('space', 'space', 'Ô đỗ xe', 'zone'),
    ]),
    preset('hotel', 'Khách sạn', 'Tách cơ sở lưu trú và hạng phòng. Sức chứa tính theo số phòng của từng hạng.', [
        resource('property', 'property', 'Cơ sở lưu trú'), resource('room-type', 'room-type', 'Hạng phòng', 'property'),
    ]),
    preset('lounge', 'Phòng chờ', 'Tổ chức theo phòng chờ và khu vực. Sức chứa tính theo số khách.', [
        resource('lounge', 'property', 'Phòng chờ'), resource('area', 'zone', 'Khu vực phòng chờ', 'lounge'),
        resource('seating', 'capacity', 'Sức chứa khu vực', 'area'),
    ]),
    preset('fast-track', 'Làn làm thủ tục ưu tiên', 'Tổ chức theo khu vực và làn ưu tiên. Sức chứa khu chờ tính theo số khách cùng lúc.', [
        resource('checkpoint', 'zone', 'Khu vực làm thủ tục'), resource('lane', 'zone', 'Làn ưu tiên', 'checkpoint'),
        resource('queue', 'capacity', 'Sức chứa khu chờ', 'lane'),
    ]),
    preset('shuttle', 'Xe đưa đón', 'Tổ chức theo điểm đón. Sức chứa tính theo số ghế trên xe.', [
        resource('stop', 'zone', 'Điểm đón xe'), resource('seats', 'capacity', 'Sức chứa trên xe', 'stop'),
    ]),
    preset('ev-charging', 'Sạc xe điện', 'Tách khu sạc và vị trí sạc. Sức chứa tính theo số vị trí sạc.', [
        resource('charging-zone', 'zone', 'Khu sạc xe điện'), resource('charging-space', 'space', 'Vị trí sạc', 'charging-zone'),
    ]),
    preset('baggage-storage', 'Giữ hành lý', 'Tổ chức theo quầy và khu lưu giữ. Sức chứa tính theo số kiện hành lý.', [
        resource('counter', 'property', 'Quầy giữ hành lý'), resource('storage', 'zone', 'Khu lưu giữ', 'counter'),
        resource('items', 'capacity', 'Sức chứa hành lý', 'storage'),
    ]),
    preset('car-rental', 'Thuê ô tô', 'Tổ chức theo quầy và điểm giao nhận. Sức chứa khu giao nhận tính theo số xe.', [
        resource('counter', 'property', 'Quầy thuê ô tô'), resource('pickup', 'zone', 'Điểm giao nhận xe', 'counter'),
        resource('vehicles', 'capacity', 'Sức chứa khu giao nhận', 'pickup'),
    ]),
    preset('food', 'Ăn uống', 'Tổ chức theo cơ sở ăn uống và khu phục vụ. Sức chứa tính theo số chỗ ngồi.', [
        resource('restaurant', 'property', 'Cơ sở ăn uống'), resource('dining', 'zone', 'Khu phục vụ', 'restaurant'),
        resource('seats', 'capacity', 'Số chỗ ngồi', 'dining'),
    ]),
    preset('duty-free', 'Nhận hàng miễn thuế', 'Tách cửa hàng và quầy nhận hàng. Sức chứa khu chờ tính theo số khách cùng lúc.', [
        resource('store', 'property', 'Cửa hàng miễn thuế'), resource('pickup', 'zone', 'Quầy nhận hàng', 'store'),
    ]),
]);

/**
 * Applies an editor preset. Resource templates contain structure only and require opt-in.
 * @template {{kind?: string, names?: Record<string, string>, resources?: readonly {key: string}[]}} T
 * @param {T} draft
 * @param {string} kind
 * @param {{includeResources?: boolean}} [options]
 */
export function applyServicePreset(draft, kind, { includeResources = false } = {}) {
    const entry = SERVICE_PRESETS.find(item => item.kind === kind);
    if (!entry) throw new RangeError('Mẫu dịch vụ không hợp lệ.');
    const names = { ...draft.names };
    if (!names.vi?.trim()) names.vi = entry.label;
    return { ...draft, kind: entry.kind, names,
        ...(includeResources && !draft.resources?.length && { resources: entry.resources.map(row => ({ ...row })) }) };
}
