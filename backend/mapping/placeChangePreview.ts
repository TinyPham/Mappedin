import {PlaceReadError, validatePlaceId, validateSourceScope} from '../places/placeRepository';
import {hashJson, type Release} from '../releases/manifest';
import {assertReleaseReviewContext} from './legacyLinkReview';

const queryKeys = ['sourceKey', 'expectedManifestSha256', 'operation', 'fromPlaceIds', 'toPlaceIds'];
const maxIdsPerSide = 5;
type PlaceChangeQuery = {
    sourceKey: string;
    expectedManifestSha256: string;
    operation: 'split' | 'merge' | 'move';
    fromPlaceIds: string[];
    toPlaceIds: string[];
};

function parsePlaceIds(csv: unknown, field: string): string[] {
    if (typeof csv !== 'string') {
        throw new PlaceReadError(400, 'INVALID_PLACE_CHANGE_QUERY', `${field} must be a single CSV string of PlaceId UUIDs.`);
    }
    const ids = csv.split(',', maxIdsPerSide + 1);
    if (ids.length > maxIdsPerSide) {
        throw new PlaceReadError(400, 'INVALID_PLACE_CHANGE_CARDINALITY', `${field} must contain at most five PlaceIds.`);
    }
    return ids.map(id => validatePlaceId(id).toLowerCase());
}

export function validatePlaceChangeQuery(query: unknown): PlaceChangeQuery {
    if (query === null || typeof query !== 'object' || Array.isArray(query) ||
        Reflect.ownKeys(query).length !== queryKeys.length ||
        !queryKeys.every(key => Object.prototype.hasOwnProperty.call(query, key))) {
        throw new PlaceReadError(400, 'INVALID_PLACE_CHANGE_QUERY', 'Provide exactly sourceKey, expectedManifestSha256, operation, fromPlaceIds and toPlaceIds.');
    }

    const fields = query as Record<string, unknown>;
    const sourceKey = validateSourceScope(fields.sourceKey);
    const {expectedManifestSha256, operation} = fields;
    if (typeof expectedManifestSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedManifestSha256)) {
        throw new PlaceReadError(400, 'INVALID_MANIFEST_SHA256', 'Provide the SHA-256 of the selected release manifest.');
    }
    if (operation !== 'split' && operation !== 'merge' && operation !== 'move') {
        throw new PlaceReadError(400, 'INVALID_PLACE_CHANGE_QUERY', 'Choose split, merge or move.');
    }

    const fromPlaceIds = parsePlaceIds(fields.fromPlaceIds, 'fromPlaceIds');
    const toPlaceIds = parsePlaceIds(fields.toPlaceIds, 'toPlaceIds');
    const selected = [...fromPlaceIds, ...toPlaceIds];
    if (new Set(selected).size !== selected.length) {
        throw new PlaceReadError(400, 'DUPLICATE_PLACE_ID', 'Every selected PlaceId must be distinct across both sides.');
    }
    const countMatchesOperation = {
        split: fromPlaceIds.length === 1 && toPlaceIds.length >= 2,
        merge: fromPlaceIds.length >= 2 && toPlaceIds.length === 1,
        move: fromPlaceIds.length === 1 && toPlaceIds.length === 1
    };
    if (!countMatchesOperation[operation]) {
        throw new PlaceReadError(400, 'INVALID_PLACE_CHANGE_CARDINALITY', 'Split requires 1 to 2–5, merge 2–5 to 1, and move 1 to 1.');
    }

    return {sourceKey, expectedManifestSha256: expectedManifestSha256.toLowerCase(), operation, fromPlaceIds, toPlaceIds};
}

type Blocker = {code: string; detail: string; placeId?: string};
type PlaceProjection = {
    placeId: string;
    name: string | null;
    identityKind: 'physical' | 'service' | 'legacy_unknown' | null;
    lifecycle: 'published' | 'draft' | 'retired' | null;
    floorKey: string | null;
    areaListId: number | null;
};
type Occupancy = {servicePlaceId: string; currentPhysicalPlaceIds: string[]; proposedPhysicalPlaceId: string};
type Relation = {fromPlaceId: string; toPlaceId: string; kind: 'split' | 'merge'};

const lowerId = (value: unknown) => typeof value === 'string' ? value.toLowerCase() : '';
const nonblank = (value: unknown) => typeof value === 'string' ? value.trim() || null : null;
const isCurrent = (value: unknown) => value === true || value === 1;

function projectPlace(placeId: string, row: Record<string, unknown>, floorKey: string | null): PlaceProjection {
    const {IdentityKind, Lifecycle, LegacyAreaListID} = row;
    return {
        placeId,
        name: nonblank(row.VN) ?? nonblank(row.Name) ?? nonblank(row.EN),
        identityKind: IdentityKind === 'physical' || IdentityKind === 'service' || IdentityKind === 'legacy_unknown' ? IdentityKind : null,
        lifecycle: Lifecycle === 'published' || Lifecycle === 'draft' || Lifecycle === 'retired' ? Lifecycle : null,
        floorKey,
        areaListId: typeof LegacyAreaListID === 'number' && Number.isSafeInteger(LegacyAreaListID) ? LegacyAreaListID : null
    };
}

// The caller supplies a release already integrity-checked by the WP05 reader.
export function buildPlaceChangePreview(release: Release, input: PlaceChangeQuery) {
    assertReleaseReviewContext(release, input);
    const {snapshot, manifest} = release;
    const {sourceKey, operation, fromPlaceIds, toPlaceIds} = input;

    const sourceId = lowerId(manifest.mapArtifact.id);
    const places = new Map(snapshot.places.map(row => [lowerId(row.PlaceId), row]));
    const bindings = new Map(snapshot.bindings.geometry
        .filter(row => lowerId(row.SourceArtifactId) === sourceId && isCurrent(row.IsCurrent) && row.ReleaseState === 'published')
        .map(row => [lowerId(row.PlaceId), row]));
    const floorKeys = new Map(snapshot.floors.registry.map(row => [lowerId(row.FloorId), nonblank(row.LegacyFloorKey)]));
    const floorKey = (placeId: string) => floorKeys.get(lowerId(bindings.get(placeId)?.FloorId)) ?? null;

    const blockers: Blocker[] = [];
    function select(ids: string[]): PlaceProjection[] {
        const selected: PlaceProjection[] = [];
        for (const placeId of ids) {
            const row = places.get(placeId);
            if (!row) {
                blockers.push({code: 'PLACE_NOT_IN_SNAPSHOT', placeId, detail: `Place ${placeId} is absent from the selected snapshot.`});
                continue;
            }
            const place = projectPlace(placeId, row, floorKey(placeId));
            selected.push(place);
            if (place.identityKind === 'legacy_unknown') {
                blockers.push({code: 'LEGACY_UNKNOWN_IDENTITY', placeId, detail: `Place ${placeId} needs an approved physical or service classification.`});
            } else if (!place.identityKind || !bindings.has(placeId)) {
                blockers.push({code: 'UNVERIFIED_PLACE_IDENTITY', placeId, detail: `Place ${placeId} needs a typed identity and a verified current binding in this source.`});
            } else if (place.lifecycle !== 'published' && place.lifecycle !== 'draft') {
                blockers.push({code: 'PLACE_LIFECYCLE_UNAVAILABLE', placeId, detail: 'Place must be published or a draft.'});
            }
        }
        return selected;
    }

    const from = select(fromPlaceIds);
    const to = select(toPlaceIds);
    const relations: Relation[] = [];
    let occupancy: Occupancy | null = null;
    if (blockers.length === 0) {
        if (operation === 'move') {
            const [service] = from;
            const [target] = to;
            if (service.identityKind !== 'service' || target.identityKind !== 'physical') {
                blockers.push({code: 'MOVE_IDENTITY_KIND_REQUIRED', detail: 'Move requires a service Place as the source and a physical Place as the target.'});
            } else {
                const current = snapshot.bindings.occupancy
                    .filter(row => lowerId(row.ServicePlaceId) === service.placeId &&
                        lowerId(row.SourceArtifactId) === sourceId && isCurrent(row.IsCurrent));
                const currentPhysicalPlaceIds = [...new Set(current.map(row => lowerId(row.PhysicalPlaceId)))].sort();
                if (current.length === 0) {
                    blockers.push({code: 'CURRENT_OCCUPANCY_REQUIRED', detail: 'The selected service has no current occupancy in this source.'});
                } else if (currentPhysicalPlaceIds.some(id => !bindings.has(id) || places.get(id)?.IdentityKind !== 'physical')) {
                    blockers.push({code: 'UNVERIFIED_CURRENT_OCCUPANCY', detail: 'A current occupancy does not resolve to a verified physical Place in this source.'});
                } else if (currentPhysicalPlaceIds.includes(target.placeId)) {
                    blockers.push({code: 'TARGET_ALREADY_OCCUPIED_BY_SERVICE', detail: 'The selected service already occupies the target Place in this source.'});
                } else {
                    occupancy = {servicePlaceId: service.placeId, currentPhysicalPlaceIds, proposedPhysicalPlaceId: target.placeId};
                    if (current.length > 1) {
                        blockers.push({code: 'MULTIPLE_CURRENT_OCCUPANCIES', detail: 'Review all current occupancy bindings and identify which would end before applying a move.'});
                    }
                }
            }
        } else if ([...from, ...to].some(place => place.identityKind !== from[0].identityKind)) {
            blockers.push({code: 'SAME_IDENTITY_KIND_REQUIRED', detail: 'Split and merge require all selected Places to share one typed identity kind.'});
        } else {
            for (const source of from) {
                for (const target of to) {
                    relations.push({fromPlaceId: source.placeId, toPlaceId: target.placeId, kind: operation});
                }
            }
        }
    }

    if (operation !== 'move') {
        blockers.push({code: 'CANDIDATE_REQUIRED', detail: 'Existing Places provide structural review only. Proposed successors require separately approved candidates and any required new geometry.'});
    }
    const oldFloorKeys = occupancy?.currentPhysicalPlaceIds.map(id => floorKey(id) ?? 'unrecorded').join(', ');
    blockers.push(
        {code: 'ANCHORS_REQUIRED', detail: occupancy
            ? `Verify navigation anchors for the current physical floor(s) ${oldFloorKeys} and target physical floor ${to[0].floorKey ?? 'unrecorded'}.`
            : 'Verify navigation anchors and any required geometry before enabling routing.'},
        {code: 'REFERENCE_REVIEW_REQUIRED', detail: 'Review content, categories, flight and kiosk navigation, and physical restrictions for each affected Place. Restrictions stay with their physical Place.'},
        {code: 'APPLY_NOT_IMPLEMENTED', detail: 'Applying Place changes is outside this staging preview.'}
    );

    const preview = {mode: 'staging-place-change-preview', releaseId: release.releaseId, manifestSha256: release.manifestSha256,
        sourceKey, operation, readOnly: true, applyAllowed: false, navigationAllowed: false,
        from, to, relations, occupancy, blockers} as const;
    return {...preview, previewSha256: hashJson(preview)};
}
