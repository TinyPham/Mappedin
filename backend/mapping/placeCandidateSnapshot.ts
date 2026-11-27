import {isDeepStrictEqual} from 'node:util';
import {hashPlaceContent, PLACE_CONTENT_LIMITS, projectPlaceContent, type PlaceContent} from '../places/placeContentModel';
import {
    LEGACY_LOCALE_FIELDS, validateExtendedContent, validateProfileFieldValue, validateProfileRegistry,
    type ExtendedContent, type PlaceProfileRegistry, type ProfileField
} from '../places/placeProfileRegistryModel';
import {ReleaseError, type Release, type Snapshot} from '../releases/manifest';
import {
    applyPlaceContentOverrides, assertProfileSnapshotComplete, type PlaceContentOverrideRow
} from '../releases/placeContentSnapshot';
import type {buildFieldDecisionPreview} from './placeFieldDecisions';

type Profiles = NonNullable<Snapshot['placeProfiles']>;
type ProfileRow = Profiles['places'][number];

const own = (record: object, key: string) => Object.prototype.hasOwnProperty.call(record, key);
const idKey = (id: unknown) => typeof id === 'string' ? id.toLowerCase() : '';
const nameFields = new Set(Object.values(LEGACY_LOCALE_FIELDS).map(locale => locale.name));
const emptyExtended = (): ExtendedContent => ({locales: {}, custom: {}});

function fail(code: string, message: string): never {
    throw new ReleaseError(409, code, message);
}

function customValue(value: unknown, present: boolean | undefined, field: ProfileField, registry: PlaceProfileRegistry): unknown {
    if (present === false && (value === null || value === undefined)) return undefined;
    if (present === undefined || present === true) {
        try {
            return validateProfileFieldValue(value, field, registry);
        } catch {
            // The projection must use the types and bounds of the pinned registry.
        }
    }
    return fail('INVALID_CUSTOM_FIELD_VALUE', `Invalid projected value for custom.${field.id}.`);
}

function validateProfileRow(extended: ExtendedContent, registry: PlaceProfileRegistry, placeId: string): void {
    try {
        validateExtendedContent(extended, registry);
    } catch {
        fail('INVALID_PROFILE_SNAPSHOT', `Extended content for Place ${placeId} is invalid for the pinned registry.`);
    }
}

export function materializePlaceContentCandidate(base: Release, items: ReturnType<typeof buildFieldDecisionPreview>['items']): {
    snapshot: Snapshot;
    changedCells: number;
} {
    const {snapshot: raw} = base;
    const places = new Map<string, Snapshot['places'][number]>();
    const areaCounts = new Map<number, number>();
    for (const place of raw.places) {
        const id = idKey(place.PlaceId);
        if (!id || places.has(id)) fail('FIELD_PLACE_UNRESOLVED', 'Place IDs must resolve to unique snapshot rows.');
        places.set(id, place);
        const area = place.LegacyAreaListID;
        areaCounts.set(area, (areaCounts.get(area) ?? 0) + 1);
    }

    const profileRows = new Map<string, ProfileRow>();
    let registry: PlaceProfileRegistry | undefined;
    if (raw.placeProfiles !== undefined) {
        const profiles = raw.placeProfiles;
        if (!profiles || profiles.schemaVersion !== 1 || !Number.isSafeInteger(profiles.registryRevision) ||
            profiles.registryRevision < 1 || !Array.isArray(profiles.places)) {
            fail('INVALID_PROFILE_SNAPSHOT', 'Invalid pinned profile snapshot.');
        }
        try {
            registry = validateProfileRegistry(profiles.registry);
        } catch {
            fail('INVALID_PROFILE_SNAPSHOT', 'Invalid pinned profile registry.');
        }
        for (const row of profiles.places) {
            const id = idKey(row?.placeId);
            if (!places.has(id) || profileRows.has(id) || !Number.isSafeInteger(row.revision) ||
                row.revision < 1 || !row.extended?.locales || !row.extended?.custom) {
                fail('INVALID_PROFILE_SNAPSHOT', 'Profile rows must uniquely reference snapshot Places and have valid revisions.');
            }
            validateProfileRow(row.extended, registry, id);
            profileRows.set(id, row);
        }
    }
    const customFields = new Map(registry?.fields.map(field => [`custom.${field.id}`, field]));
    const legacyContent = new Map<string, PlaceContent>();
    const legacyEdits = new Map<string, PlaceContent>();
    const customEdits = new Map<string, ExtendedContent>();
    const writable = new Set<string>();
    let changedCells = 0;

    function resolve(id: unknown): string {
        const key = idKey(id);
        if (!places.has(key)) fail('FIELD_PLACE_UNRESOLVED', `Place ${key} is absent from the snapshot.`);
        return key;
    }

    function readLegacy(placeId: string): PlaceContent {
        const cached = legacyContent.get(placeId);
        if (cached) return cached;
        const place = places.get(placeId);
        const information = raw.information.filter(row => row.AreaListID === place.LegacyAreaListID);
        if (information.length > 1) fail('AMBIGUOUS_INFORMATION', `Place ${placeId} has multiple information rows.`);
        const content = projectPlaceContent({...place, ...information[0]});
        legacyContent.set(placeId, content);
        return content;
    }

    // Evaluate all cells against the base, even if an earlier decision stages an edit to that Place.
    function stage(placeId: string, field: string, definition: ProfileField | undefined,
        before: unknown, beforePresent: boolean | undefined, after: unknown, afterPresent: boolean | undefined,
        write: boolean): void {
        const cell = `${placeId}:${field}`;
        if (write) {
            if (writable.has(cell)) fail('DUPLICATE_WRITABLE_CELL', `Multiple decisions can write ${field} on Place ${placeId}.`);
            writable.add(cell);
        }
        const hasBefore = before !== undefined || beforePresent !== undefined;
        if (definition) {
            const original = profileRows.get(placeId)?.extended;
            const current = original && own(original.custom, definition.id)
                ? customValue(original.custom[definition.id], true, definition, registry) : undefined;
            if (hasBefore && !isDeepStrictEqual(current, customValue(before, beforePresent, definition, registry))) {
                fail('STALE_FIELD_PREVIEW', `Projected value for ${field} on Place ${placeId} differs from the snapshot.`);
            }
            if (!write) return;
            const next = customValue(after, afterPresent, definition, registry);
            if (isDeepStrictEqual(current, next)) return;
            const extended = customEdits.get(placeId) ?? (original ? structuredClone(original) : emptyExtended());
            if (next === undefined) delete extended.custom[definition.id];
            else extended.custom[definition.id] = next;
            customEdits.set(placeId, extended);
        } else {
            const current = readLegacy(placeId)[field];
            if (hasBefore && current !== before) {
                fail('STALE_FIELD_PREVIEW', `Projected value for ${field} on Place ${placeId} differs from the snapshot.`);
            }
            if (!write || current === after) return;
            if (after !== null && typeof after !== 'string') {
                fail('INVALID_CONTENT_OVERRIDE', `Invalid projected value for ${field}.`);
            }
            const area = places.get(placeId).LegacyAreaListID;
            if (!nameFields.has(field) && (!Number.isSafeInteger(area) || areaCounts.get(area) !== 1)) {
                fail('AMBIGUOUS_INFORMATION', `Place ${placeId} requires a unique legacy area for information edits.`);
            }
            const edits = legacyEdits.get(placeId) ?? {};
            edits[field] = after as string | null;
            legacyEdits.set(placeId, edits);
        }
        changedCells++;
    }

    for (const item of items) {
        const {field, action} = item;
        const definition = customFields.get(field);
        if (!definition && !own(PLACE_CONTENT_LIMITS, field)) fail('FIELD_NOT_WRITABLE', `Field ${field} is not writable.`);
        if (action !== 'keep' && action !== 'clear' && action !== 'copy' && action !== 'move') {
            fail('FIELD_ACTION_UNAVAILABLE', `Cannot materialize action ${action} for ${field}.`);
        }
        const target = resolve(item.targetPlaceId);
        stage(target, field, definition, item.before, item.beforePresent, item.after, item.afterPresent, action !== 'keep');
        if (action === 'copy' || action === 'move') {
            stage(resolve(item.fromPlaceId), field, definition, item.sourceBefore, item.sourceBeforePresent,
                item.sourceAfter, item.sourceAfterPresent, action === 'move');
        }
    }

    // WP06 owns sparse legacy validation, snapshot copying, and information row creation.
    const overrides: PlaceContentOverrideRow[] = [...legacyEdits.keys()].sort().map(placeId => ({
        SourceArtifactId: raw.source[0].SourceArtifactId, PlaceId: placeId, Revision: 1,
        BaseContentHash: hashPlaceContent(readLegacy(placeId)), OverridesJson: JSON.stringify(legacyEdits.get(placeId))
    }));
    const snapshot = applyPlaceContentOverrides(raw, overrides);
    if (snapshot.placeProfiles && registry) {
        const rows = new Map(snapshot.placeProfiles.places.map(row => [idKey(row.placeId), row]));
        for (const placeId of [...customEdits.keys()].sort()) {
            const existing = rows.get(placeId);
            const revision = (existing?.revision ?? 0) + 1;
            if (!Number.isSafeInteger(revision)) fail('INVALID_PROFILE_SNAPSHOT', `Profile revision overflow for Place ${placeId}.`);
            const extended = customEdits.get(placeId);
            validateProfileRow(extended, registry, placeId);
            rows.set(placeId, {...existing, placeId: existing?.placeId ?? placeId, revision, extended});
        }
        snapshot.placeProfiles.places = [...rows.values()];
        assertProfileSnapshotComplete(snapshot, registry, snapshot.placeProfiles.places);
    }
    return {snapshot, changedCells};
}
