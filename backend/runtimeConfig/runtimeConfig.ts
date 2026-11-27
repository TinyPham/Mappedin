import { normalizeKioskId } from '../kiosks/kioskValidation';
import { exactKeys, hashJson, ReleaseError, uuid } from '../releases/manifest';

// Keep these IDs in sync with the theme selector in main/html/index.html and
// TranslationManager bootstrap in main/main-function/index.ts.
const themes = ['classic', 'honeycrisp', 'nightblue', 'beachplease', 'freshmint', 'starlight'] as const;
const locales = ['vn', 'en', 'zh', 'ja', 'ko'] as const;
type Settings = { theme: typeof themes[number]; locale: typeof locales[number] };
const defaults: Readonly<Settings> = { theme: 'classic', locale: 'vn' };
const fields = ['theme', 'locale'] as const;
type Field = typeof fields[number];

type Scope = 'site' | 'kiosk';
type Overrides = Partial<Settings>;
type PreviewInput = Record<Scope, Overrides>;
export const savedRuntimeScopes = ['floors', 'categories', 'places', 'kiosks'] as const;
type SavedScope = typeof savedRuntimeScopes[number];
type ScopedOverrides = Partial<Record<SavedScope, Record<string, Overrides>>>;
export type RuntimeConfigData = { schemaVersion: 1; scoped?: ScopedOverrides } & PreviewInput;
type Resolved<T> = { value: T; source: 'bootstrap' | Scope };
type Effective = { [K in Field]: Resolved<Settings[K]> };
type DiffEntry = { scope: Scope; field: Field; from: Resolved<Settings[Field]>; to: Resolved<Settings[Field]> };

export const runtimeConfigBoundary = { schemaVersion: 1, publicRuntimeAllowed: false } as const;
const boundary = runtimeConfigBoundary;

export function describeRuntimeConfig() {
    return {
        ...boundary,
        defaults: { ...defaults },
        capabilities: { themes: [...themes], locales: [...locales] }
    };
}

function assertObjectWithKeys(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
    exactKeys(value, keys);
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) {
        throw new ReleaseError(400, 'INVALID_INPUT', 'A plain configuration object is required.');
    }
}

function readCapability<T extends string>(object: Record<string, unknown>, field: Field, allowed: readonly T[]): T | undefined {
    if (!Object.prototype.hasOwnProperty.call(object, field)) return undefined;
    const selected = allowed.find(value => value === object[field]);
    if (selected === undefined) {
        throw new ReleaseError(400, 'UNSUPPORTED_CAPABILITY', `Unsupported ${field} capability.`);
    }
    return selected;
}

function readOverrides(value: unknown): Overrides {
    assertObjectWithKeys(value, [...fields]);
    return {
        theme: readCapability(value, 'theme', themes),
        locale: readCapability(value, 'locale', locales)
    };
}

function sparseOverrides(scope: Overrides): Overrides {
    return {
        ...(scope.theme === undefined ? {} : { theme: scope.theme }),
        ...(scope.locale === undefined ? {} : { locale: scope.locale })
    };
}

export function normalizeRuntimeScopeId(scope: SavedScope, id: string): string {
    if (scope === 'floors' || scope === 'places') return uuid(id);
    if (scope === 'categories' && /^[1-9]\d{0,9}$/.test(id) && Number(id) <= 2147483647) return id;
    if (scope === 'kiosks' && /^[a-z0-9_-]{1,100}$/i.test(id) &&
        !['__proto__', 'constructor', 'prototype'].includes(id.toLowerCase())) return normalizeKioskId(id);
    throw new ReleaseError(400, 'INVALID_RUNTIME_SCOPE_ID', 'Invalid runtime configuration scope ID.');
}

function readScopedOverrides(value: unknown): ScopedOverrides {
    assertObjectWithKeys(value, [...savedRuntimeScopes]);
    const scoped: ScopedOverrides = {};
    let count = 0;
    for (const scope of savedRuntimeScopes) {
        if (!Object.prototype.hasOwnProperty.call(value, scope)) continue;
        const map = value[scope];
        if (!map || typeof map !== 'object') {
            throw new ReleaseError(400, 'INVALID_INPUT', 'A scoped override map is required.');
        }
        const ids = Object.keys(map);
        assertObjectWithKeys(map, ids);
        count += ids.length;
        if (count > 200) throw new ReleaseError(400, 'INVALID_INPUT', 'Too many saved runtime scope IDs.');
        const canonicalIds = new Set<string>();
        const entries: [string, Overrides][] = [];
        for (const id of ids) {
            const canonical = normalizeRuntimeScopeId(scope, id);
            if (canonicalIds.has(canonical)) {
                throw new ReleaseError(400, 'INVALID_INPUT', 'A runtime scope ID occurs more than once.');
            }
            canonicalIds.add(canonical);
            const overrides = sparseOverrides(readOverrides(map[id]));
            if (Object.keys(overrides).length) entries.push([canonical, overrides]);
        }
        if (entries.length) scoped[scope] = Object.fromEntries(entries);
    }
    return scoped;
}

export function validateRuntimeConfigPreview(input: unknown): PreviewInput {
    assertObjectWithKeys(input, ['schemaVersion', 'site', 'kiosk']);
    if (input.schemaVersion !== boundary.schemaVersion) {
        throw new ReleaseError(400, 'UNSUPPORTED_SCHEMA_VERSION', 'Runtime configuration schemaVersion must be 1.');
    }
    return { site: readOverrides(input.site), kiosk: readOverrides(input.kiosk) };
}

export function validateRuntimeConfigData(value: unknown): RuntimeConfigData {
    assertObjectWithKeys(value, ['schemaVersion', 'site', 'kiosk', 'scoped']);
    const { scoped: input, ...base } = value;
    const { site, kiosk } = validateRuntimeConfigPreview(base);
    const scoped = Object.prototype.hasOwnProperty.call(value, 'scoped') ? readScopedOverrides(input) : {};
    return { schemaVersion: boundary.schemaVersion, site: sparseOverrides(site), kiosk: sparseOverrides(kiosk),
        ...(Object.keys(scoped).length ? { scoped } : {}) };
}

export function compareRuntimeConfigs(before: RuntimeConfigData, after: RuntimeConfigData) {
    const previous = previewRuntimeConfig(before).result.effective;
    const { effective } = previewRuntimeConfig(after).result;
    const diff: DiffEntry[] = [];
    for (const scope of ['site', 'kiosk'] as const) for (const field of fields) {
        const from = previous[scope][field];
        const to = effective[scope][field];
        if (from.value !== to.value || from.source !== to.source) diff.push({ scope, field, from, to });
    }
    const scopedDiff: { scope: SavedScope; id: string; field: Field; from: string | null; to: string | null }[] = [];
    for (const scope of savedRuntimeScopes) {
        const previousScope = before.scoped?.[scope] ?? {};
        const nextScope = after.scoped?.[scope] ?? {};
        const ids = [...new Set([...Object.keys(previousScope), ...Object.keys(nextScope)])].sort();
        for (const id of ids) for (const field of fields) {
            const from = previousScope[id]?.[field] ?? null;
            const to = nextScope[id]?.[field] ?? null;
            if (from !== to) scopedDiff.push({ scope, id, field, from, to });
        }
    }
    return { effective, diff, ...(scopedDiff.length ? { scopedDiff } : {}) };
}

function resolve<T>(parent: Resolved<T>, override: T | undefined, scope: Scope): Resolved<T> {
    return override === undefined ? parent : { value: override, source: scope };
}

export function previewRuntimeConfig(input: PreviewInput) {
    const bootstrap: Effective = {
        theme: { value: defaults.theme, source: 'bootstrap' },
        locale: { value: defaults.locale, source: 'bootstrap' }
    };
    const diff: DiffEntry[] = [];
    function apply(scope: Scope, parent: Effective): Effective {
        const effective: Effective = {
            theme: resolve(parent.theme, input[scope].theme, scope),
            locale: resolve(parent.locale, input[scope].locale, scope)
        };
        for (const field of fields) {
            const from = parent[field];
            const to = effective[field];
            if (from.value !== to.value || from.source !== to.source) diff.push({ scope, field, from, to });
        }
        return effective;
    }
    const site = apply('site', bootstrap);
    const kiosk = apply('kiosk', site);
    const result = { effective: { site, kiosk }, diff };
    return { ...boundary, digest: hashJson(result), result };
}
