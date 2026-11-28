import assert from 'node:assert/strict';
import test from 'node:test';
import { SERVICE_PRESETS, applyServicePreset } from '../../src/admin/portalV3/servicePresets.js';

test('presets cover all ten service kinds and draft only their administrative fields', () => {
    assert.deepEqual(SERVICE_PRESETS.map(({ kind }) => kind), ['parking', 'hotel', 'lounge', 'fast-track', 'shuttle',
        'ev-charging', 'baggage-storage', 'car-rental', 'food', 'duty-free']);
    for (const preset of SERVICE_PRESETS) {
        const draft = applyServicePreset({ names: {}, actions: [], offers: [] }, preset.kind);
        assert.deepEqual(draft, { kind: preset.kind, names: { vi: preset.label }, actions: [], offers: [] });
        assert.ok(preset.resourceHint.trim());
        assert.doesNotMatch(JSON.stringify(preset), /https?:|external-booking|providerKey|amountMinor|externalRef/);
    }
});

test('opt-in resource scaffolds have supported types and valid parent chains', () => {
    const resourceTypes = new Set(['building', 'floor', 'zone', 'space', 'property', 'room-type', 'capacity']);
    for (const { kind } of SERVICE_PRESETS) {
        const { resources } = applyServicePreset({ resources: [] }, kind, { includeResources: true });
        const visited = new Set();
        assert.ok(resources.length);
        for (const resource of resources) {
            assert.ok(resourceTypes.has(resource.kind), kind);
            assert.ok(!visited.has(resource.key), kind);
            if (resource.parentKey) assert.ok(visited.has(resource.parentKey), kind);
            assert.deepEqual(Object.keys(resource).sort(), resource.parentKey
                ? ['key', 'kind', 'label', 'parentKey'] : ['key', 'kind', 'label']);
            visited.add(resource.key);
        }
        resources[0].label = 'Đã sửa';
        assert.notEqual(applyServicePreset({}, kind, { includeResources: true }).resources[0].label, 'Đã sửa');
    }
    const kinds = kind => applyServicePreset({}, kind, { includeResources: true }).resources.map(row => row.kind);
    assert.deepEqual(kinds('parking'), ['building', 'floor', 'zone', 'space']);
    assert.deepEqual(kinds('hotel'), ['property', 'room-type']);
    assert.deepEqual(kinds('ev-charging'), ['zone', 'space']);
});

test('applying a preset preserves existing translations, resources and operator configuration', () => {
    const draft = {
        kind: 'custom', names: { vi: 'Dịch vụ do đơn vị vận hành đặt tên', en: 'Operator name' },
        descriptions: { vi: 'Nội dung đã nhập' }, resources: [{ key: 'existing', kind: 'zone', label: 'Khu A' }],
        actions: [{ key: 'site', kind: 'website', label: 'Trang chính thức', url: 'https://fixture.example.test' }],
        offers: [{ key: 'existing', label: 'Gói hiện có' }], placeIds: ['place-id'], channels: ['kiosk'], active: false,
    };
    assert.deepEqual(applyServicePreset(draft, 'lounge', { includeResources: true }), { ...draft, kind: 'lounge' });
    assert.equal(draft.kind, 'custom');
    assert.deepEqual(applyServicePreset({ names: { vi: ' ', en: 'Other' } }, 'hotel').names,
        { vi: 'Khách sạn', en: 'Other' });
    assert.throws(() => applyServicePreset(draft, 'unknown'), RangeError);
});
