import { exactKeys, hashJson, ReleaseError } from '../releases/manifest';
import { describeRuntimeConfig, normalizeRuntimeScopeId, validateRuntimeConfigData, type RuntimeConfigData } from './runtimeConfig';

type Field = 'theme' | 'locale';
type Overrides = Partial<{ theme: string; locale: string }>;
type HierarchyMap = Record<string, Overrides>;
type Context = Partial<Record<'buildingId' | 'floorId' | 'categoryId' | 'placeId' | 'kioskId', string>>;
type ScopeMap = {
    buildings: HierarchyMap;
    floors: HierarchyMap;
    categories: HierarchyMap;
    places: HierarchyMap;
    kiosks: HierarchyMap;
};
export type RuntimeConfigHierarchy = {
    schemaVersion: 1;
    base: RuntimeConfigData;
    context: Context;
    overrides: ScopeMap;
};

const contextKeys = ['buildingId', 'floorId', 'categoryId', 'placeId', 'kioskId'] as const;
const scopeKeys = ['buildings', 'floors', 'categories', 'places', 'kiosks'] as const;
const fieldKeys: Field[] = ['theme', 'locale'];

function plain(value: unknown, keys?: readonly string[]) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new ReleaseError(400, 'INVALID_INPUT', 'A runtime configuration object is required.');
    }
    if (keys) exactKeys(value, [...keys]);
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
        throw new ReleaseError(400, 'INVALID_INPUT', 'A plain runtime configuration object is required.');
    }
    return value as Record<string, unknown>;
}

function validId(value: unknown): value is string {
    return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(value) &&
        value !== '__proto__' && value !== 'prototype' && value !== 'constructor';
}

function validateOverrides(input: unknown): Overrides {
    // Reuse exactly the same capability and field validation as saved WP13 drafts.
    return validateRuntimeConfigData({ schemaVersion: 1, site: input, kiosk: {} }).site;
}

function validateMap(input: unknown): HierarchyMap {
    const map = plain(input);
    const keys = Object.keys(map);
    if (keys.length > 200) {
        throw new ReleaseError(400, 'INVALID_INPUT', 'Too many scoped runtime overrides.');
    }
    const result: HierarchyMap = Object.create(null);
    for (const id of keys.sort()) {
        if (!validId(id)) throw new ReleaseError(400, 'INVALID_INPUT', 'Invalid runtime scope identity.');
        result[id] = validateOverrides(map[id]);
    }
    return result;
}

/**
 * Stage-only, read-only preview of scoped inheritance. IDs are supplied
 * explicitly by the caller and must be verified against the relevant registry
 * before a future durable scoped-draft implementation can publish them.
 */
function validateContext(input: unknown): Context {
    const rawContext = plain(input, contextKeys);
    const context: Context = {};
    for (const key of contextKeys) {
        if (!Object.prototype.hasOwnProperty.call(rawContext, key)) continue;
        if (!validId(rawContext[key])) {
            throw new ReleaseError(400, 'INVALID_INPUT', 'Invalid runtime scope identity.');
        }
        context[key] = rawContext[key] as string;
    }
    return context;
}

export function validateRuntimeConfigHierarchy(input: unknown): RuntimeConfigHierarchy {
    const data = plain(input, ['schemaVersion', 'base', 'context', 'overrides']);
    if (data.schemaVersion !== 1) {
        throw new ReleaseError(400, 'UNSUPPORTED_SCHEMA_VERSION', 'Unsupported runtime hierarchy preview schema.');
    }
    const base = validateRuntimeConfigData(data.base);
    const context = validateContext(data.context);
    const rawOverrides = plain(data.overrides, scopeKeys);
    const overrides = {} as ScopeMap;
    for (const key of scopeKeys) {
        if (!Object.prototype.hasOwnProperty.call(rawOverrides, key)) {
            throw new ReleaseError(400, 'INVALID_INPUT', 'All runtime scope maps must be supplied.');
        }
        overrides[key] = validateMap(rawOverrides[key]);
    }
    return { schemaVersion: 1, base, context, overrides };
}

export function validatePublishedRuntimeContext(input: unknown): Context {
    const context = validateContext(input);
    if (context.floorId) context.floorId = normalizeRuntimeScopeId('floors', context.floorId);
    if (context.categoryId) context.categoryId = normalizeRuntimeScopeId('categories', context.categoryId);
    if (context.placeId) context.placeId = normalizeRuntimeScopeId('places', context.placeId);
    if (context.kioskId) context.kioskId = normalizeRuntimeScopeId('kiosks', context.kioskId);
    return context;
}

export function previewPublishedRuntimeHierarchy(base: RuntimeConfigData, context: Context) {
    return previewRuntimeConfigHierarchy({ schemaVersion: 1, base, context, overrides: {
        buildings: {}, floors: {}, categories: {}, places: {}, kiosks: {}, ...base.scoped
    }});
}

type Resolved = { value: string; source: string };
type Effective = Record<Field, Resolved>;

export function previewRuntimeConfigHierarchy(input: RuntimeConfigHierarchy) {
    const { defaults } = describeRuntimeConfig();
    let effective: Effective = {
        theme: { value: defaults.theme, source: 'bootstrap' },
        locale: { value: defaults.locale, source: 'bootstrap' }
    };
    const trace: { scope: string; effective: Effective }[] = [{ scope: 'bootstrap', effective }];
    const diff: { scope: string; field: Field; from: Resolved; to: Resolved }[] = [];
    function apply(scope: string, overrides: Overrides) {
        const before = effective;
        effective = {
            theme: overrides.theme === undefined ? before.theme : { value: overrides.theme, source: scope },
            locale: overrides.locale === undefined ? before.locale : { value: overrides.locale, source: scope }
        };
        for (const field of fieldKeys) {
            if (before[field].value !== effective[field].value || before[field].source !== effective[field].source) {
                diff.push({ scope, field, from: before[field], to: effective[field] });
            }
        }
        trace.push({ scope, effective });
    }

    apply('site', input.base.site);
    const order = [
        ['buildingId', 'buildings', 'building'], ['floorId', 'floors', 'floor'],
        ['categoryId', 'categories', 'category'], ['placeId', 'places', 'place']
    ] as const;
    for (const [contextKey, mapKey, prefix] of order) {
        const id = input.context[contextKey];
        if (id) apply(`${prefix}:${id}`, input.overrides[mapKey][id] ?? {});
    }
    apply('kiosk', input.base.kiosk);
    const kioskId = input.context.kioskId;
    if (kioskId) apply(`kiosk:${kioskId}`, input.overrides.kiosks[kioskId] ?? {});

    const result = { effective, trace, diff };
    return { schemaVersion: 1, publicRuntimeAllowed: false, digest: hashJson(result), result };
}
