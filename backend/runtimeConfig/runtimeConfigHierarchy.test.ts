import assert from 'node:assert/strict';
import test from 'node:test';
import { hashJson } from '../releases/manifest';
import { previewRuntimeConfigHierarchy, validateRuntimeConfigHierarchy } from './runtimeConfigHierarchy';

const example = () => ({
    schemaVersion: 1,
    base: { schemaVersion: 1, site: { theme: 'nightblue' }, kiosk: { locale: 'en' } },
    context: { buildingId: 'T1', floorId: 'GF', categoryId: 'food', placeId: 'P123', kioskId: 'K01' },
    overrides: {
        buildings: { T1: { locale: 'ja' } },
        floors: { GF: { theme: 'freshmint' } },
        categories: { food: { locale: 'ko' } },
        places: { P123: { locale: 'zh' } },
        kiosks: { K01: { theme: 'starlight' } }
    }
});

test('resolves site → building → floor → category → place → kiosk using explicit IDs', () => {
    const output = previewRuntimeConfigHierarchy(validateRuntimeConfigHierarchy(example()));
    assert.equal(output.publicRuntimeAllowed, false);
    assert.deepEqual(output.result.effective, {
        theme: { value: 'starlight', source: 'kiosk:K01' },
        locale: { value: 'en', source: 'kiosk' }
    });
    assert.deepEqual(output.result.trace.map(step => step.scope), [
        'bootstrap', 'site', 'building:T1', 'floor:GF', 'category:food', 'place:P123', 'kiosk', 'kiosk:K01'
    ]);
    assert.deepEqual(output.result.diff.map(row => [row.scope, row.field]), [
        ['site', 'theme'], ['building:T1', 'locale'], ['floor:GF', 'theme'],
        ['category:food', 'locale'], ['place:P123', 'locale'], ['kiosk', 'locale'], ['kiosk:K01', 'theme']
    ]);
    assert.equal(output.digest, hashJson(output.result));
});

test('ignores overrides at identities not selected in the context', () => {
    const input = example();
    input.context.floorId = 'L2';
    const output = previewRuntimeConfigHierarchy(validateRuntimeConfigHierarchy(input));
    assert.equal(output.result.effective.theme.value, 'starlight');
    assert.equal(output.result.trace.some(step => step.scope === 'floor:GF'), false);
    assert.equal(output.result.trace.some(step => step.scope === 'floor:L2'), true);
});

test('rejects extra scopes, prototype pollution, enum drift and unbounded identity maps', () => {
    const input = example();
    for (const invalid of [
        { ...input, publicRuntimeAllowed: true },
        { ...input, context: { ...input.context, sql: 'DROP TABLE' } },
        { ...input, context: { ...input.context, floorId: '../private' } },
        { ...input, overrides: { ...input.overrides, floors: { GF: { theme: 'unknown' } } } },
        { ...input, overrides: { ...input.overrides, floors: JSON.parse('{"__proto__":{"theme":"nightblue"}}') } },
        { ...input, overrides: { ...input.overrides, buildings: Object.fromEntries(Array.from({ length: 202 }, (_, n) => [`B${n}`, {}])) } },
        { ...input, overrides: { ...input.overrides, places: { P123: { sql: 'SELECT 1' } } } },
        { ...input, base: { schemaVersion: 1, site: {}, kiosk: {}, floor: {} } }
    ]) assert.throws(() => validateRuntimeConfigHierarchy(invalid));
});

test('has reproducible hashes irrespective of JSON property order', () => {
    const input = example();
    const baseline = previewRuntimeConfigHierarchy(validateRuntimeConfigHierarchy(input));
    const copy = JSON.parse(JSON.stringify(input));
    copy.context = Object.fromEntries(Object.entries(copy.context).reverse());
    copy.overrides = Object.fromEntries(Object.entries(copy.overrides).reverse());
    const repeat = previewRuntimeConfigHierarchy(validateRuntimeConfigHierarchy(copy));
    assert.deepEqual(repeat, baseline);
});
