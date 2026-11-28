import assert from 'node:assert/strict';
import test from 'node:test';
import { hashJson, ReleaseError } from '../releases/manifest';
import { compareRuntimeConfigs, describeRuntimeConfig, previewRuntimeConfig, validateRuntimeConfigData,
    validateRuntimeConfigPreview } from './runtimeConfig';

const preview = (site: unknown, kiosk: unknown) =>
    previewRuntimeConfig(validateRuntimeConfigPreview({ schemaVersion: 1, site, kiosk }));

test('keeps old snapshot hashes and canonicalizes saved scope identities', () => {
    const base = { schemaVersion: 1, site: {}, kiosk: {} };
    const floor = 'ABCDEF01-1234-4234-8234-123456789002';
    const scoped = validateRuntimeConfigData({ ...base, scoped: {
        floors: { [floor]: { theme: 'nightblue' } }, categories: { '7': {} }, kiosks: { 'kiosk-1': { locale: 'ja' } }
    }});
    assert.deepEqual(scoped, { ...base, scoped: {
        floors: { [floor.toLowerCase()]: { theme: 'nightblue' } }, kiosks: { 'KIOSK-1': { locale: 'ja' } }
    }});
    assert.equal(hashJson(validateRuntimeConfigData({ ...base, scoped: {} })), hashJson(base));
    assert.deepEqual(compareRuntimeConfigs(validateRuntimeConfigData(base), scoped).scopedDiff, [
        { scope: 'floors', id: floor.toLowerCase(), field: 'theme', from: null, to: 'nightblue' },
        { scope: 'kiosks', id: 'KIOSK-1', field: 'locale', from: null, to: 'ja' }
    ]);
});

test('rejects ambiguous or unsupported saved scope data', () => {
    const floor = 'abcdef01-1234-4234-8234-123456789002';
    for (const scoped of [
        { buildings: { T1: { theme: 'classic' } } }, { categories: { '01': { theme: 'classic' } } },
        { floors: { [floor]: { theme: 'classic' }, [floor.toUpperCase()]: { theme: 'nightblue' } } },
        { places: { anything: { locale: 'en' } } }, { kiosks: { K1: { locale: 'unknown' } } },
        { kiosks: JSON.parse('{"__proto__":{"locale":"ja"}}') }
    ]) assert.throws(() => validateRuntimeConfigData({ schemaVersion: 1, site: {}, kiosk: {}, scoped }));
});

test('describes the bootstrap defaults and existing frontend capability IDs', () => {
    assert.deepEqual(describeRuntimeConfig(), {
        schemaVersion: 1,
        defaults: { theme: 'classic', locale: 'vn' },
        capabilities: {
            themes: ['classic', 'honeycrisp', 'nightblue', 'beachplease', 'freshmint', 'starlight'],
            locales: ['vn', 'en', 'zh', 'ja', 'ko']
        },
        publicRuntimeAllowed: false
    });
});

test('empty overrides resolve both scopes to bootstrap with an empty diff', () => {
    const effective = {
        theme: { value: 'classic', source: 'bootstrap' },
        locale: { value: 'vn', source: 'bootstrap' }
    };
    const output = preview({}, {});
    assert.deepEqual(output.result, { effective: { site: effective, kiosk: effective }, diff: [] });
    assert.equal(output.schemaVersion, 1);
    assert.equal(output.publicRuntimeAllowed, false);
    assert.deepEqual(Object.keys(output).sort(), ['digest', 'publicRuntimeAllowed', 'result', 'schemaVersion']);
});

test('resolves site overrides, kiosk overrides and inherited sources per field', () => {
    const bootstrapTheme = { value: 'classic', source: 'bootstrap' };
    const bootstrapLocale = { value: 'vn', source: 'bootstrap' };
    const siteTheme = { value: 'nightblue', source: 'site' };
    const siteLocale = { value: 'en', source: 'site' };
    const kioskLocale = { value: 'ja', source: 'kiosk' };
    assert.deepEqual(preview({ theme: 'nightblue', locale: 'en' }, { locale: 'ja' }).result, {
        effective: {
            site: { theme: siteTheme, locale: siteLocale },
            kiosk: { theme: siteTheme, locale: kioskLocale }
        },
        diff: [
            { scope: 'site', field: 'theme', from: bootstrapTheme, to: siteTheme },
            { scope: 'site', field: 'locale', from: bootstrapLocale, to: siteLocale },
            { scope: 'kiosk', field: 'locale', from: siteLocale, to: kioskLocale }
        ]
    });
});

test('includes an explicit override in the diff even when just its source changes', () => {
    assert.deepEqual(preview({ theme: 'classic' }, { theme: 'classic' }).result.diff, [
        { scope: 'site', field: 'theme', from: { value: 'classic', source: 'bootstrap' }, to: { value: 'classic', source: 'site' } },
        { scope: 'kiosk', field: 'theme', from: { value: 'classic', source: 'site' }, to: { value: 'classic', source: 'kiosk' } }
    ]);
});

test('digest is canonical SHA-256 of result and changes when the effective source changes', () => {
    const output = preview({ theme: 'classic', locale: 'ja' }, {});
    assert.match(output.digest, /^[a-f0-9]{64}$/);
    assert.equal(output.digest, hashJson(output.result));
    assert.equal(output.digest, preview({ locale: 'ja', theme: 'classic' }, {}).digest);
    assert.notEqual(output.digest, preview({ locale: 'ja' }, {}).digest);
});

test('rejects unsupported schema versions, scopes, keys, and non-object scopes', () => {
    const input = { schemaVersion: 1, site: {}, kiosk: {} };
    for (const version of [2, '1', null, undefined]) {
        assert.throws(() => validateRuntimeConfigPreview({ ...input, schemaVersion: version }), {
            status: 400, code: 'UNSUPPORTED_SCHEMA_VERSION'
        });
    }
    for (const invalid of [
        null, [], { schemaVersion: 1, site: {} }, { schemaVersion: 1, kiosk: {} },
        { ...input, site: [] }, { ...input, kiosk: null }, { ...input, site: new Date() },
        { ...input, building: {} }, { ...input, floor: {} }, { ...input, category: {} },
        { ...input, place: {} }, { ...input, siteId: 'default' }, { ...input, kioskId: 'kiosk-1' },
        { ...input, site: { sql: 'SELECT 1' } }, { ...input, kiosk: { js: 'void 0' } },
        { ...input, kiosk: { url: 'https://example.invalid/theme.json' } },
        JSON.parse('{"schemaVersion":1,"site":{"__proto__":{}},"kiosk":{}}'),
        { ...input, site: Object.create({ theme: 'nightblue' }) }
    ]) {
        assert.throws(() => validateRuntimeConfigPreview(invalid), { status: 400, code: 'INVALID_INPUT' });
    }
});

test('accepts only exact enum IDs and keeps rejected values out of error messages', () => {
    for (const values of [
        { theme: 'future' }, { theme: ' Classic ' }, { theme: null }, { theme: 1 },
        { locale: 'vi' }, { locale: 'EN' }, { locale: ['en'] }, { locale: undefined },
        { theme: 'https://example.invalid/theme.json' }, { theme: 'javascript:void(0)' }, { locale: 'SELECT 1' }
    ]) {
        assert.throws(() => preview({}, values), (error: ReleaseError) => {
            assert.equal(error.status, 400);
            assert.equal(error.code, 'UNSUPPORTED_CAPABILITY');
            assert.doesNotMatch(error.message, /example\.invalid|javascript:|SELECT 1/);
            return true;
        });
    }
});
