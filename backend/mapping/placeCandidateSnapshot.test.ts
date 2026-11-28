import assert from 'node:assert/strict';
import test from 'node:test';
import {DEFAULT_PLACE_PROFILE_REGISTRY, type ProfileField} from '../places/placeProfileRegistryModel';
import {buildRelease, sourceAuthority, verifyRelease, type Snapshot} from '../releases/manifest';
import {buildFieldDecisionPreview, validateFieldDecisions} from './placeFieldDecisions';
import {materializePlaceContentCandidate} from './placeCandidateSnapshot';

const sourceId = '715a93f3-813e-455c-8dfb-dc6039c70386';
const source = '715a93f3-813e-455c-8dfb-dc6039c703ab';
const target = '715a93f3-813e-455c-8dfb-dc6039c703ac';
const other = '715a93f3-813e-455c-8dfb-dc6039c703ad';
const stamp = '2026-11-19T00:00:00.000Z';
const blank = () => ({locales: {}, custom: {}});
const fields: ProfileField[] = [
    {id: 'capacity', label: 'Capacity', type: 'number', required: false, min: 0},
    {id: 'note', label: 'Note', type: 'localizedText', required: false},
    {id: 'image', label: 'Image', type: 'media', required: false}
];

function release(snapshot = fixture()) {
    return buildRelease({releaseId: sourceId, siteId: 'default', label: 'Candidate base', createdAt: stamp,
        createdBy: 'test', restoredFromReleaseId: null, snapshot});
}

function fixture(): Snapshot {
    const places = [source.toUpperCase(), target, other].map((PlaceId, index) => ({
        PlaceId, LegacyAreaListID: index + 1, MappedinID: 'shape' + index, FloorID: null,
        IdentityKind: 'physical', Lifecycle: 'published', Name: 'Fallback ' + index,
        VN: ['Nguồn', 'Đích', 'Khác'][index], EN: 'Same'
    }));
    return {
        source: [{SourceArtifactId: sourceId, SourceKey: 'legacy-import:v1', IsPublished: true}],
        places, information: [{InformationID: 991, AreaListID: 1, Phone: '123', LocationDetail_JA: 'Keep'}],
        taxonomy: {categories: [{CategoryID: 17}], subcategories: [], assignments: [{PlaceId: target}]},
        floors: {registry: [], translations: []},
        bindings: {geometry: places.map(place => ({
            SourceArtifactId: sourceId, PlaceId: place.PlaceId, SourceAreaListID: place.LegacyAreaListID,
            SourceMappedinID: place.MappedinID, FloorId: null, IsCurrent: true, ReleaseState: 'published'
        })), floors: [], occupancy: []},
        aliases: [], operations: [{Key: 'protected'}], providerGenerations: []
    };
}

function withProfiles(snapshot = fixture()) {
    const registry = structuredClone(DEFAULT_PLACE_PROFILE_REGISTRY);
    registry.locales.push({code: 'fr', label: 'French', aliases: [], fallback: 'en', font: 'system', direction: 'ltr', sdkLocale: null});
    registry.fields = structuredClone(fields);
    const profiles: NonNullable<Snapshot['placeProfiles']> = {schemaVersion: 1, registryRevision: 42, registry, places: [
        {placeId: source.toUpperCase(), revision: 8, extended: {
            locales: {fr: {description: 'Source française'}}, custom: {capacity: 0, note: {vi: 'Nguồn', fr: 'Source'}}
        }},
        {placeId: target, revision: 3, extended: {locales: {fr: {name: 'Cible'}}, custom: {capacity: null, image: null}}}
    ]};
    snapshot.placeProfiles = profiles;
    return snapshot;
}

type Items = Parameters<typeof materializePlaceContentCandidate>[1];

function splitPlan(base: ReturnType<typeof release>) {
    return {
        operation: 'split', releaseId: base.releaseId, manifestSha256: base.manifestSha256,
        from: [{placeId: source}], to: [{placeId: target}, {placeId: other}]
    } as ReturnType<typeof import('./placeChangePreview').buildPlaceChangePreview>;
}

test('materializes legacy preview changes, preserves source authority and leaves the base immutable', () => {
    const base = release();
    const before = structuredClone(base);
    const {items, blockers} = buildFieldDecisionPreview(base, splitPlan(base), validateFieldDecisions([
        {field: 'Phone', action: 'move', fromPlaceId: source, targetPlaceId: target},
        {field: 'VN', action: 'copy', fromPlaceId: source, targetPlaceId: target},
        {field: 'EN', action: 'copy', fromPlaceId: source, targetPlaceId: target},
        {field: 'VN', action: 'keep', targetPlaceId: other},
        {field: 'OpeningHours', action: 'clear', targetPlaceId: other}
    ]));
    assert.deepEqual(blockers, []);
    const {snapshot, changedCells} = materializePlaceContentCandidate(base, items);
    assert.equal(changedCells, 3);
    assert.equal(snapshot.places[1].VN, 'Nguồn');
    assert.deepEqual(snapshot.places[0], before.snapshot.places[0]);
    assert.deepEqual(snapshot.information[0], {...before.snapshot.information[0], Phone: null});
    assert.equal(snapshot.information.length, 2);
    assert.equal(snapshot.information[1].InformationID, null);
    assert.equal(snapshot.information[1].AreaListID, 2);
    assert.equal(snapshot.information[1].Phone, '123');
    assert.equal(snapshot.information[1].OpeningHours, null);
    for (const key of ['source', 'taxonomy', 'floors', 'bindings', 'aliases', 'operations', 'providerGenerations'] as const) {
        assert.deepEqual(snapshot[key], before.snapshot[key]);
    }
    assert.equal(sourceAuthority(snapshot), sourceAuthority(before.snapshot));
    assert.deepEqual(verifyRelease(base), before);
    assert.notEqual(release(snapshot).manifest.contentVersion, base.manifest.contentVersion);
});

test('keeps profile ids and pinned registry and bumps each edited row once', () => {
    const base = release(withProfiles());
    const before = structuredClone(base.snapshot);
    const items: Items = [
        {field: 'custom.capacity', targetPlaceId: target, action: 'move', fromPlaceId: source,
            before: null, after: 0, sourceBefore: 0, sourceAfter: null,
            beforePresent: true, afterPresent: true, sourceBeforePresent: true, sourceAfterPresent: false},
        {field: 'custom.note', targetPlaceId: target, action: 'copy', fromPlaceId: source,
            before: null, after: {fr: 'Source', vi: 'Nguồn'}, sourceBefore: {vi: 'Nguồn', fr: 'Source'},
            sourceAfter: {vi: 'Nguồn', fr: 'Source'}, beforePresent: false},
        {field: 'custom.image', targetPlaceId: other, action: 'clear',
            before: null, after: null, beforePresent: false, afterPresent: true}
    ];
    const {snapshot, changedCells} = materializePlaceContentCandidate(base, items);
    assert.equal(changedCells, 4);
    assert.deepEqual(snapshot.placeProfiles, {...before.placeProfiles, places: [
        {placeId: source.toUpperCase(), revision: 9, extended: {
            locales: {fr: {description: 'Source française'}}, custom: {note: {vi: 'Nguồn', fr: 'Source'}}
        }},
        {placeId: target, revision: 4, extended: {
            locales: {fr: {name: 'Cible'}}, custom: {capacity: 0, image: null, note: {vi: 'Nguồn', fr: 'Source'}}
        }},
        {placeId: other, revision: 1, extended: {locales: {}, custom: {image: null}}}
    ]});
    assert.deepEqual(base.snapshot, before);
    assert.deepEqual(snapshot.places, before.places);
    assert.deepEqual(snapshot.information, before.information);
    assert.notStrictEqual(snapshot.placeProfiles.places[0].extended.locales, base.snapshot.placeProfiles.places[0].extended.locales);
    assert.notStrictEqual(snapshot.placeProfiles.places[0].extended.custom.note, base.snapshot.placeProfiles.places[0].extended.custom.note);
});

test('materializes the typed preview including explicit null on the moved source', () => {
    const raw = withProfiles();
    raw.placeProfiles.places[1].extended.custom.note = {en: 'Target-only translation'};
    const base = release(raw);
    const {items, blockers} = buildFieldDecisionPreview(base, splitPlan(base), validateFieldDecisions([
        {field: 'custom.note', action: 'move', fromPlaceId: source, targetPlaceId: target},
        {field: 'custom.capacity', action: 'keep', targetPlaceId: other}
    ]));
    assert.deepEqual(blockers, []);
    const {snapshot, changedCells} = materializePlaceContentCandidate(base, items);
    assert.equal(changedCells, 2);
    assert.deepEqual(snapshot.placeProfiles.places, [
        {placeId: source.toUpperCase(), revision: 9, extended: {
            locales: {fr: {description: 'Source française'}}, custom: {capacity: 0, note: null}
        }},
        {placeId: target, revision: 4, extended: {
            locales: {fr: {name: 'Cible'}}, custom: {capacity: null, image: null, note: {vi: 'Nguồn', fr: 'Source'}}
        }}
    ]);
});

test('missing custom values stay missing and equivalent typed values do not bump revisions', () => {
    const base = release(withProfiles());
    const items: Items = [
        {field: 'custom.capacity', targetPlaceId: target, action: 'clear', before: null, after: null},
        {field: 'custom.note', targetPlaceId: source, action: 'copy', fromPlaceId: source,
            before: {vi: 'Nguồn', fr: 'Source'}, after: {fr: 'Source', vi: 'Nguồn'}},
        {field: 'custom.capacity', targetPlaceId: other, action: 'copy', fromPlaceId: target,
            before: null, after: null, beforePresent: false, afterPresent: false}
    ];
    assert.deepEqual(materializePlaceContentCandidate(base, items), {snapshot: base.snapshot, changedCells: 0});
});

test('rejects duplicate potential writes, including a move source colliding with another target', () => {
    const base = release(withProfiles());
    const edit: Items[number] = {field: 'Phone', targetPlaceId: source, action: 'clear', before: '123', after: null};
    const move: Items[number] = {field: 'Phone', targetPlaceId: target, action: 'move', fromPlaceId: source,
        before: null, after: '123', sourceBefore: '123', sourceAfter: null};
    for (const items of [[edit, {...edit, targetPlaceId: source.toUpperCase()}], [edit, move], [move, edit]]) {
        assert.throws(() => materializePlaceContentCandidate(base, items), {code: 'DUPLICATE_WRITABLE_CELL'});
    }
});

test('rejects unresolved places and fields, ambiguous information or profiles, and invalid values', () => {
    const base = release(withProfiles());
    const clear: Items[number] = {field: 'Phone', targetPlaceId: source, action: 'clear', before: '123', after: null};
    assert.throws(() => materializePlaceContentCandidate(base, [{...clear, targetPlaceId: 'unknown'}]),
        {code: 'FIELD_PLACE_UNRESOLVED'});
    for (const field of ['Name', 'PlaceId', 'custom.unknown', 'custom.constructor']) {
        assert.throws(() => materializePlaceContentCandidate(base, [{...clear, field}]), {code: 'FIELD_NOT_WRITABLE'});
    }
    assert.throws(() => materializePlaceContentCandidate(base, [{...clear, after: 'x'.repeat(201)}]),
        {code: 'INVALID_CONTENT_OVERRIDE'});
    assert.throws(() => materializePlaceContentCandidate(base, [{
        field: 'custom.capacity', targetPlaceId: target, action: 'copy', fromPlaceId: source, before: null, after: '0'
    }]), {code: 'INVALID_CUSTOM_FIELD_VALUE'});
    assert.throws(() => materializePlaceContentCandidate(base, [{...clear, before: 'stale'}]),
        {code: 'STALE_FIELD_PREVIEW'});
    const badInfo = fixture();
    badInfo.information.push({...badInfo.information[0], InformationID: 992});
    assert.throws(() => materializePlaceContentCandidate(release(badInfo), [clear]), {code: 'AMBIGUOUS_INFORMATION'});
    const badProfile = release(withProfiles());
    badProfile.snapshot.placeProfiles.places.push({
        placeId: source, revision: 1, extended: blank()
    });
    assert.throws(() => materializePlaceContentCandidate(badProfile, []), {code: 'INVALID_PROFILE_SNAPSHOT'});
    const shared = fixture();
    shared.places[1].LegacyAreaListID = 1;
    shared.bindings.geometry[1].SourceAreaListID = 1;
    assert.throws(() => materializePlaceContentCandidate(release(shared), [clear]), {code: 'AMBIGUOUS_INFORMATION'});
});

test('checks required custom values on all final places and leaves historical releases readable', () => {
    const raw = withProfiles();
    raw.placeProfiles.registry.fields[0].required = true;
    raw.placeProfiles.places[1].extended.custom.capacity = 1;
    const base = release(raw);
    assert.deepEqual(verifyRelease(base).snapshot, raw);
    assert.throws(() => materializePlaceContentCandidate(base, []), {code: 'PROFILE_REQUIRED_DATA_MISSING'});
    const fill: Items[number] = {field: 'custom.capacity', targetPlaceId: other, action: 'copy', fromPlaceId: source,
        before: null, beforePresent: false, after: 0};
    assert.equal(materializePlaceContentCandidate(base, [fill]).changedCells, 1);
    const move: Items[number] = {...fill, action: 'move', sourceBefore: 0, sourceAfter: null};
    assert.throws(() => materializePlaceContentCandidate(base, [move]), {code: 'PROFILE_REQUIRED_DATA_MISSING'});
    assert.deepEqual(release(verifyRelease(base).snapshot).snapshot, raw);
});
