export const LOCATION_LANGUAGES = ['vn', 'en', 'zh', 'ja', 'ko'] as const;
type Locale = typeof LOCATION_LANGUAGES[number];
type Localized = Partial<Record<Locale, string | null>>;

export type LocationPatch = {
    names?: Localized;
    descriptions?: Localized;
    locationDetail?: Localized;
    phone?: string | null;
    hours?: string | null;
    uiImage?: string | null;
    editorImage?: string | null;
    runUrl?: string | null;
};

function locales(values: any): Localized {
    const result: Localized = {};
    for (const lang of LOCATION_LANGUAGES) result[lang] = values?.[lang] ?? (lang === 'vn' ? values?.vi : null) ?? null;
    return result;
}

export function toAdminLocation(source: any) {
    const names = locales(source.names);
    const descriptions = locales(source.descriptions);
    const details = locales(source.locationDetail);
    const translations: Record<string, { name: string; description: string; locationDetail: string }> = {};
    for (const lang of LOCATION_LANGUAGES) {
        translations[lang] = { name: names[lang] ?? '', description: descriptions[lang] ?? '', locationDetail: details[lang] ?? '' };
    }
    return {
        id: source.id,
        mappedinId: source.mappedinId,
        floorId: source.floorId ?? null,
        categoryId: source.categoryId ?? null,
        image: source.uiImage ?? source.image ?? null,
        editorImage: source.editorImage ?? null,
        runUrl: source.runUrl ?? null,
        phone: source.phone ?? null,
        hours: source.openingHours ?? source.hours ?? null,
        translations,
        revision: source.revision ?? null,
        readOnly: Boolean(source.readOnly)
    };
}

export function validateLocationPatch(input: unknown): LocationPatch {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Patch must be an object');
    const patch: any = {};
    const limits: Record<string, number> = { phone: 50, hours: 100, uiImage: 500, editorImage: 500, runUrl: 500 };
    const groups: Record<string, number> = { names: 255, descriptions: 65535, locationDetail: 65535 };
    for (const [field, value] of Object.entries(input)) {
        if (field in limits) {
            if (value !== null && typeof value !== 'string') throw new Error(`${field} must be a string or null`);
            if (typeof value === 'string' && value.length > limits[field]) throw new Error(`${field} exceeds ${limits[field]} characters`);
            patch[field] = value;
        } else if (field in groups) {
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${field} must be an object`);
            const changed: Record<string, string | null> = {};
            for (const [rawLocale, entry] of Object.entries(value)) {
                const locale = rawLocale === 'vi' ? 'vn' : rawLocale;
                if (!LOCATION_LANGUAGES.includes(locale as Locale)) throw new Error(`Unsupported language ${rawLocale}`);
                if (locale in changed) throw new Error(`Duplicate language ${locale}`);
                if (entry !== null && typeof entry !== 'string') throw new Error(`${field}.${locale} must be a string or null`);
                if (typeof entry === 'string' && entry.length > groups[field]) throw new Error(`${field}.${locale} exceeds ${groups[field]} characters`);
                changed[locale] = entry as string | null;
            }
            if (Object.keys(changed).length) patch[field] = changed;
        } else {
            throw new Error(`Unsupported location field ${field}`);
        }
    }
    if (!Object.keys(patch).length) throw new Error('Patch has no changed fields');
    return patch;
}

export function diffAdminLocation(before: any, after: any): LocationPatch {
    const patch: LocationPatch = {};
    for (const key of ['phone', 'hours', 'uiImage', 'editorImage', 'runUrl'] as const) {
        if (before[key] !== after[key]) (patch as any)[key] = after[key] ?? null;
    }
    for (const [formField, patchField] of [['name', 'names'], ['description', 'descriptions'], ['locationDetail', 'locationDetail']] as const) {
        const changes: any = {};
        for (const lang of LOCATION_LANGUAGES) {
            const previous = before.translations?.[lang]?.[formField] ?? '';
            const current = after.translations?.[lang]?.[formField] ?? '';
            if (previous !== current) changes[lang] = current;
        }
        if (Object.keys(changes).length) (patch as any)[patchField] = changes;
    }
    return patch;
}
