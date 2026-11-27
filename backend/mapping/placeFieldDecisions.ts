import {PLACE_CONTENT_LIMITS, PlaceContentError, projectPlaceContent, type PlaceContent} from '../places/placeContentModel';
import {placeProfileCompleteness, validateProfileFieldValue, validateProfileRegistry,
    type PlaceProfileRegistry, type ProfileField} from '../places/placeProfileRegistryModel';
import {PlaceReadError, validatePlaceId} from '../places/placeRepository';
import type {Release, Snapshot} from '../releases/manifest';
import type {buildPlaceChangePreview} from './placeChangePreview';

export type FieldDecision = {field: string; targetPlaceId: string} & (
    {action: 'copy' | 'move'; fromPlaceId: string} |
    {action: 'keep' | 'clear' | 'template'; fromPlaceId?: never}
);

type Blocker = {code: string; detail: string};
type PreviewValue = string | number | Record<string, string | null> | null;
type PreviewItem = {
    field: string;
    targetPlaceId: string;
    action: FieldDecision['action'];
    fromPlaceId?: string;
    before: PreviewValue;
    after: PreviewValue;
    beforePresent?: boolean;
    afterPresent?: boolean;
    sourceBefore?: PreviewValue;
    sourceAfter?: PreviewValue;
    sourceBeforePresent?: boolean;
    sourceAfterPresent?: boolean;
};

const own = (value: object, key: string | number) => Object.prototype.hasOwnProperty.call(value, key);
const fieldKey = (placeId: string, field: string) => `${placeId}:${field}`;

function customFieldId(path: string): string | undefined {
    const id = /^custom\.([a-z][a-z0-9_]{0,63})$/.exec(path)?.[1];
    return id === 'constructor' || id === 'prototype' ? undefined : id;
}

// Request parsing precedes release selection. The preview checks registry membership.
export function validateFieldDecisions(value: unknown): FieldDecision[] {
    if (!Array.isArray(value) || value.length > 85) {
        throw new PlaceReadError(400, 'INVALID_FIELD_DECISIONS', 'Provide an array of at most 85 field decisions.');
    }

    const validated: FieldDecision[] = [];
    const targets = new Set<string>();
    for (let index = 0; index < value.length; index++) {
        const item: unknown = value[index];
        const invalid = () => new PlaceReadError(400, 'INVALID_FIELD_DECISION', `Invalid field decision at index ${index}.`);
        if (!own(value, index) || item === null || typeof item !== 'object' ||
            ![Object.prototype, null].includes(Object.getPrototypeOf(item))) {
            throw invalid();
        }

        const {field, targetPlaceId, action, fromPlaceId} = item as Record<string, unknown>;
        const transfer = action === 'copy' || action === 'move';
        const keys = transfer ? ['field', 'targetPlaceId', 'action', 'fromPlaceId'] : ['field', 'targetPlaceId', 'action'];
        if (Reflect.ownKeys(item).length !== keys.length || !keys.every(key => own(item, key)) ||
            typeof field !== 'string' || (!own(PLACE_CONTENT_LIMITS, field) && customFieldId(field) === undefined) ||
            (!transfer && action !== 'keep' && action !== 'clear' && action !== 'template')) {
            throw invalid();
        }

        const target = validatePlaceId(targetPlaceId).toLowerCase();
        const key = fieldKey(target, field);
        if (targets.has(key)) {
            throw new PlaceReadError(400, 'DUPLICATE_FIELD_DECISION', `Provide one decision for ${field} on target Place ${target}.`);
        }
        targets.add(key);
        const base = {field, targetPlaceId: target};
        if (transfer) {
            validated.push({...base, action, fromPlaceId: validatePlaceId(fromPlaceId).toLowerCase()});
        } else {
            validated.push({...base, action});
        }
    }
    return validated;
}

type ContentEvidence = {content: PlaceContent} | {blocker: Blocker};

function resolveContent(snapshot: Snapshot, placeId: string): ContentEvidence {
    const places = snapshot.places.filter(row => typeof row.PlaceId === 'string' && row.PlaceId.toLowerCase() === placeId);
    if (places.length !== 1) {
        return {blocker: {code: 'FIELD_PLACE_UNRESOLVED', detail: `Place ${placeId} must resolve to one snapshot Place row.`}};
    }

    const [place] = places;
    const information = Number.isSafeInteger(place.LegacyAreaListID)
        ? snapshot.information.filter(row => row.AreaListID === place.LegacyAreaListID)
        : [];
    if (information.length > 1) {
        return {blocker: {code: 'AMBIGUOUS_INFORMATION', detail: `Place ${placeId} matches multiple AreaInformation rows.`}};
    }
    try {
        return {content: projectPlaceContent({...place, ...information[0]})};
    } catch (error) {
        if (!(error instanceof PlaceContentError)) throw error;
        return {blocker: {code: error.code, detail: `Place ${placeId} has invalid snapshot content.`}};
    }
}

type ProfilePlaces = NonNullable<Snapshot['placeProfiles']>['places'];
type ProfileEvidence = {registry: PlaceProfileRegistry; places: ProfilePlaces} | {blocker: Blocker};

function resolveProfiles(profiles: Snapshot['placeProfiles']): ProfileEvidence {
    if (!profiles) {
        return {blocker: {code: 'FIELD_PROFILE_REGISTRY_UNAVAILABLE', detail: 'The selected release has no Place Profile registry.'}};
    }
    try {
        return {registry: validateProfileRegistry(profiles.registry), places: profiles.places};
    } catch (error) {
        if (!(error instanceof PlaceContentError)) throw error;
        return {blocker: {code: error.code, detail: 'The selected release has an invalid Place Profile registry.'}};
    }
}

function readCustomField(places: ProfilePlaces, placeId: string, definition: ProfileField, registry: PlaceProfileRegistry):
    {value: PreviewValue; present: boolean} | {blocker: Blocker} {
    const custom = places.find(row => row.placeId.toLowerCase() === placeId)?.extended.custom;
    if (!custom || !own(custom, definition.id)) return {value: null, present: false};

    try {
        const stored = custom[definition.id];
        const value = validateProfileFieldValue(stored, definition, registry);
        // Capture already canonicalizes locale aliases. Previewing must preserve the stored keys.
        if (definition.type === 'localizedText' && stored !== null && Object.keys(stored).some(locale => !own(value, locale))) {
            throw new PlaceContentError(400, 'INVALID_CUSTOM_FIELD_VALUE', 'Stored localized values must use canonical locale keys.');
        }
        return {value, present: true};
    } catch (error) {
        if (!(error instanceof PlaceContentError)) throw error;
        return {blocker: {code: error.code, detail: `Place ${placeId} has invalid snapshot content for custom.${definition.id}.`}};
    }
}

function previewCustomField(decision: FieldDecision, id: string, evidence: ProfileEvidence): PreviewItem | {blocker: Blocker} {
    if ('blocker' in evidence) return evidence;
    const {registry, places} = evidence;
    const {field, targetPlaceId, fromPlaceId, action} = decision;
    const definition = registry.fields.find(entry => entry.id === id);
    if (!definition) {
        return {blocker: {code: 'UNKNOWN_CUSTOM_FIELD', detail: `${field} is not defined in the selected release's Place Profile registry.`}};
    }

    // Required values use the profile completeness rules, including the exact default locale.
    if (definition.required && (action === 'clear' || action === 'move')) {
        return {blocker: {code: 'REQUIRED_CUSTOM_FIELD', detail: `Required field ${field} cannot be cleared or moved.`}};
    }

    const target = readCustomField(places, targetPlaceId, definition, registry);
    if ('blocker' in target) return target;
    const base = {field, targetPlaceId, action, before: target.value, beforePresent: target.present};
    if (fromPlaceId === undefined) {
        return {...base, after: action === 'clear' ? null : target.value, afterPresent: action === 'clear' || target.present};
    }

    const source = readCustomField(places, fromPlaceId, definition, registry);
    if ('blocker' in source) return source;
    if (!source.present) {
        return {blocker: {code: 'FIELD_SOURCE_VALUE_MISSING', detail: `Place ${fromPlaceId} has no snapshot value for ${field}.`}};
    }
    if (definition.required && placeProfileCompleteness({}, {locales: {}, custom: {[id]: source.value}}, registry).missing.includes(field)) {
        return {blocker: {code: 'REQUIRED_CUSTOM_FIELD', detail: `Copying ${field} from Place ${fromPlaceId} would leave the required target field incomplete.`}};
    }

    return {...base, fromPlaceId, after: source.value, afterPresent: true, sourceBefore: source.value, sourceBeforePresent: true,
        sourceAfter: action === 'move' ? null : source.value, sourceAfterPresent: true};
}

// The parent supplies the structural preview and the normalized decisions for this release.
export function buildFieldDecisionPreview(
    release: Release, preview: ReturnType<typeof buildPlaceChangePreview>, decisions: FieldDecision[]
): {items: PreviewItem[]; blockers: Blocker[]} {
    const items: PreviewItem[] = [];
    const blockers: Blocker[] = [];
    if (release.releaseId !== preview.releaseId || release.manifestSha256 !== preview.manifestSha256) {
        return {items, blockers: [{code: 'STALE_RELEASE_MANIFEST', detail: 'Field decisions require the same release snapshot as the Place change preview.'}]};
    }

    const relocating = preview.operation === 'move';
    const sources = new Set(preview.from.map(place => place.placeId));
    const targetPlaces = relocating ? preview.from.slice(0, 1).filter(place => place.identityKind === 'service') : preview.to;
    const targets = new Set(targetPlaces.map(place => place.placeId));

    // Check all in-scope transfers together so the same decisions conflict in any order.
    const transfers = new Map<string, {count: number; moving: boolean}>();
    for (const {field, targetPlaceId, fromPlaceId, action} of decisions) {
        if (relocating || fromPlaceId === undefined || !sources.has(fromPlaceId) || !targets.has(targetPlaceId)) continue;
        const key = fieldKey(fromPlaceId, field);
        const previous = transfers.get(key);
        transfers.set(key, {count: (previous?.count ?? 0) + 1, moving: action === 'move' || previous?.moving === true});
    }

    const evidence = new Map<string, ContentEvidence>();
    function read(placeId: string): ContentEvidence {
        const cached = evidence.get(placeId);
        if (cached) return cached;
        const result = resolveContent(release.snapshot, placeId);
        evidence.set(placeId, result);
        return result;
    }

    let profiles: ProfileEvidence | undefined;
    for (const decision of decisions) {
        const {field, targetPlaceId, fromPlaceId, action} = decision;
        if (!targets.has(targetPlaceId)) {
            blockers.push({code: 'FIELD_TARGET_OUT_OF_SCOPE', detail: `Place ${targetPlaceId} is outside the field decision targets for ${field}.`});
            continue;
        }
        if (action === 'template') {
            blockers.push({code: 'FIELD_TEMPLATE_UNAVAILABLE', detail: `Templates for ${field} on Place ${targetPlaceId} require the WP10 catalog.`});
            continue;
        }
        if (fromPlaceId !== undefined) {
            if (relocating) {
                blockers.push({code: 'FIELD_TRANSFER_UNAVAILABLE_FOR_MOVE', detail: `Choose keep or clear for ${field} on relocating service Place ${targetPlaceId}.`});
                continue;
            }
            if (!sources.has(fromPlaceId)) {
                blockers.push({code: 'FIELD_SOURCE_OUT_OF_SCOPE', detail: `Place ${fromPlaceId} is outside the field decision sources for ${field}.`});
                continue;
            }
            const usage = transfers.get(fieldKey(fromPlaceId, field));
            if (usage?.moving && usage.count > 1) {
                blockers.push({code: 'FIELD_SOURCE_MOVE_CONFLICT', detail: `The transfer of ${field} from Place ${fromPlaceId} to Place ${targetPlaceId} conflicts with another transfer of the same source field.`});
                continue;
            }
        }

        const id = customFieldId(field);
        if (id !== undefined) {
            profiles ??= resolveProfiles(release.snapshot.placeProfiles);
            const item = previewCustomField(decision, id, profiles);
            if ('blocker' in item) blockers.push(item.blocker);
            else items.push(item);
            continue;
        }

        const target = read(targetPlaceId);
        if ('blocker' in target) {
            blockers.push(target.blocker);
            continue;
        }
        const before = target.content[field];
        const base = {field, targetPlaceId, action, before};
        if (fromPlaceId === undefined) {
            items.push({...base, after: action === 'clear' ? null : before});
            continue;
        }

        const source = read(fromPlaceId);
        if ('blocker' in source) {
            blockers.push(source.blocker);
            continue;
        }
        const sourceBefore = source.content[field];
        items.push({...base, fromPlaceId, after: sourceBefore, sourceBefore, sourceAfter: action === 'move' ? null : sourceBefore});
    }
    return {items, blockers};
}
