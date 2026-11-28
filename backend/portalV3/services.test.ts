import assert from 'node:assert/strict';
import test from 'node:test';
import { projectService, validateService } from './services';

const base = {
    kind: 'parking', names: { vi: 'Bãi đỗ xe' }, placeIds: [], resources: [], actions: [],
    channels: ['web', 'kiosk', 'mobile'], active: true
};
const floor = { key: 'P1', parentKey: 'parking-main', label: 'Tầng P1', kind: 'floor', floorId: 'floor-p1' };
const building = { key: 'parking-main', label: 'Nhà xe', kind: 'building' };
const action = { key: 'book', kind: 'external-booking', label: 'Đặt chỗ', url: 'https://booking.example.vn/reserve?q=a@b' };
const invalid = { status: 400, code: 'INVALID_SERVICE' };

test('accepts built-in and operator kinds, including standalone and floor-only services', () => {
    for (const kind of ['parking', 'hotel', 'lounge', 'shuttle', 'baggage-storage']) {
        const value = { ...base, kind, names: { VI: ' Bãi đỗ xe ', 'en-US': 'Parking' },
            descriptions: { vi: ' Đỗ xe qua đêm ' }, resources: [floor, building], active: false };
        assert.deepEqual(validateService(value), { ...value, names: { vi: 'Bãi đỗ xe', 'en-us': 'Parking' },
            descriptions: { vi: 'Đỗ xe qua đêm' } });
    }
    assert.deepEqual(validateService(base), base);
    assert.deepEqual(validateService({ ...base, placeIds: ['place-2', 'place-1'], channels: ['mobile', 'web', 'mobile'] }),
        { ...base, placeIds: ['place-2', 'place-1'], channels: ['mobile', 'web'] });
});

test('projects public resources and actions while keeping provider identifiers private', () => {
    const externalRef = { providerKey: 'operator-pms', code: 'PRIVATE-42' };
    const value = validateService({ ...base,
        resources: [{ ...floor, capacity: 0, externalRef }, building], actions: [action],
        offers: [{ key: 'overnight', label: 'Đỗ xe qua đêm', amountMinor: 0, currency: 'vnd' }]
    });
    assert.deepEqual(value.resources[0].externalRef, externalRef);
    const projection = projectService(value);
    assert.deepEqual(projection, { ...base,
        resources: [{ ...floor, capacity: 0 }, building], actions: [action],
        offers: [{ key: 'overnight', label: 'Đỗ xe qua đêm', amountMinor: 0, currency: 'VND' }]
    });
    assert.doesNotMatch(JSON.stringify(projection), /externalRef|operator-pms|PRIVATE-42/);
    projection.resources[0].label = 'Đã sửa';
    projection.names.vi = 'Đã sửa';
    assert.equal(value.resources[0].label, floor.label);
    assert.equal(value.names.vi, base.names.vi);
    const offers = [{ key: 'stored', label: 'Ưu đãi', externalRef }];
    assert.deepEqual(projectService({ ...value, offers }).offers, [{ key: 'stored', label: 'Ưu đãi' }]);
});

test('rejects duplicate and dangling resource keys, self parents and longer cycles', () => {
    for (const resources of [
        [building, { ...building, label: 'Nhà khác' }], [floor], [{ ...building, parentKey: building.key }],
        [floor, { ...building, parentKey: 'zone' }, { key: 'zone', kind: 'zone', label: 'Khu A', parentKey: floor.key }]
    ]) assert.throws(() => validateService({ ...base, resources }), invalid);
    const resources = Array.from({ length: 10000 }, (_, index) => ({ key: `node-${index}`, kind: 'space', label: 'Chỗ đỗ xe',
        ...(index < 9999 && { parentKey: `node-${index + 1}` }) }));
    assert.equal(validateService({ ...base, resources }).resources.length, 10000);
});

test('publishes parking EV and accessible features without exposing spot mapping codes', () => {
    const bay = { key: 'ev-07', label: 'Ô sạc tiếp cận được', kind: 'space', capacity: 1,
        parkingFeatures: { evCharging: true, accessible: true } };
    const externalRef = { providerKey: 'ltia-garage-fixture', code: 'GARAGE-A1-EV-07' };
    const service = validateService({ ...base, resources: [{ ...bay, externalRef }] });
    assert.deepEqual(projectService(service).resources, [bay]);
    for (const parkingFeatures of [{ evCharging: 'yes' }, { accessible: null }, { vendorRef: 'internal' }]) {
        assert.throws(() => validateService({ ...base, resources: [{ ...bay, parkingFeatures }] }), invalid);
    }
});

test('publishes hotel amenities and accepts only a lobby linked to that hotel', () => {
    const lobby = 'de756180-6a53-4300-87c8-e537f31f534e';
    const hotel = { ...base, kind: 'hotel', placeIds: [lobby], hotel: { lobbyPlaceId: lobby,
        amenities: [' Wi-Fi miễn phí ', 'Hỗ trợ tiếp cận', 'Wi-Fi miễn phí'] } };
    const service = validateService(hotel);
    const expected = { ...hotel, hotel: { lobbyPlaceId: lobby, amenities: ['Wi-Fi miễn phí', 'Hỗ trợ tiếp cận'] } };
    assert.deepEqual(service, expected);
    assert.deepEqual(projectService(service), expected);
    assert.throws(() => validateService({ ...hotel, placeIds: [] }), invalid);
    assert.throws(() => validateService({ ...hotel, kind: 'parking' }), invalid);
    assert.throws(() => validateService({ ...hotel, hotel: { ...hotel.hotel, guestName: 'private' } }), invalid);
    assert.throws(() => validateService({ ...hotel, hotel: { ...hotel.hotel, amenities: Array(25).fill('Wi-Fi') } }), invalid);
});

test('accepts plain HTTPS links and rejects credentials and ambiguous or unsafe URLs', () => {
    const website = { ...action, key: 'website', kind: 'website', url: 'https://operator.example.vn/' };
    assert.deepEqual(validateService({ ...base, actions: [website, action] }).actions, [website, action]);
    for (const url of ['http://example.vn', '//example.vn', 'javascript:alert(1)', 'https:example.vn',
        'https:///example.vn', 'https://user:pass@example.vn', 'https://@example.vn',
        'https://example.vn\\@other.vn', 'https://exa\tmple.vn']) {
        assert.throws(() => validateService({ ...base, actions: [{ ...action, url }] }), invalid);
    }
    assert.throws(() => validateService({ ...base, actions: [action, action] }), invalid);
    assert.throws(() => validateService({ ...base, actions: [{ ...action, kind: 'purchase' }] }), invalid);
});

test('validates optional offer bounds and minor-unit amounts', () => {
    const offer = { key: 'night', label: 'Qua đêm', startsAt: '2026-11-25T20:00:00+07:00',
        endsAt: '2026-11-26T06:00:00+07:00', amountMinor: 100000, currency: 'vnd' };
    assert.deepEqual(validateService({ ...base, offers: [offer, { key: 'other', label: 'Ưu đãi khác' }] }).offers,
        [{ ...offer, startsAt: '2026-11-25T13:00:00.000Z', endsAt: '2026-11-25T23:00:00.000Z', currency: 'VND' },
            { key: 'other', label: 'Ưu đãi khác' }]);
    for (const overrides of [{ startsAt: '2026-02-29T20:00Z' }, { endsAt: offer.startsAt }, { endsAt: '2026-11-26' },
        { amountMinor: -1 }, { amountMinor: 2.5 }, { amountMinor: Number.MAX_SAFE_INTEGER + 1 }, { currency: 'VND2' }]) {
        assert.throws(() => validateService({ ...base, offers: [{ ...offer, ...overrides }] }), invalid);
    }
    assert.throws(() => validateService({ ...base, offers: [offer, offer] }), invalid);
});

test('rejects malformed service fields, localized dictionaries, resources and channel lists', () => {
    for (const overrides of [
        { kind: 'Bad Kind' }, { names: {} }, { names: { vi: ' ' } }, { names: { vi: 'Tên', VI: 'Tên khác' } },
        { names: JSON.parse('{"__proto__":"x"}') }, { descriptions: { en: false } }, { placeIds: [''] },
        { placeIds: Array(1) }, { resources: Array(1) }, { resources: [{ ...building, kind: 'unsupported' }] },
        { resources: [{ ...building, capacity: -1 }] }, { resources: [{ ...building, floorId: '' }] },
        { resources: [{ ...building, externalRef: { providerKey: 'operator' } }] },
        { resources: [{ ...building, externalRef: { providerKey: 'operator', code: '1', url: action.url } }] },
        { channels: [] }, { channels: ['app'] }, { active: 1 }, { id: 'caller-assigned' }
    ]) assert.throws(() => validateService({ ...base, ...overrides }), invalid, JSON.stringify(overrides));
});
