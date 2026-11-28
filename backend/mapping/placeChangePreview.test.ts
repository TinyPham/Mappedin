import assert from 'node:assert/strict';
import test from 'node:test';
import {PlaceReadError} from '../places/placeRepository';
import {buildRelease, hashJson, verifyRelease, type Snapshot} from '../releases/manifest';
import {buildPlaceChangePreview, validatePlaceChangeQuery as validate} from './placeChangePreview';

const sourceKey = 'legacy-import:v1';
const id = (n: number) => `abcdef00-1234-4abc-8def-${n.toString(16).padStart(12, '0')}`;
const [service, room, nextRoom, branchA, branchB, legacy, missing, sourceId, releaseId, floor1, floor2] =
    Array.from({length: 11}, (_, i) => id(i + 1));

function fixture(edit?: (snapshot: Snapshot) => void) {
    const places = [
        {PlaceId: service, LegacyAreaListID: 1, IdentityKind: 'service', Lifecycle: 'published', FloorID: null, Name: 'Service'},
        {PlaceId: room, LegacyAreaListID: 2, IdentityKind: 'physical', Lifecycle: 'published', FloorID: 'L1', Name: 'Room'},
        {PlaceId: nextRoom, LegacyAreaListID: 3, IdentityKind: 'physical', Lifecycle: 'published', FloorID: 'L2', Name: 'Room'},
        {PlaceId: branchA, LegacyAreaListID: 4, IdentityKind: 'service', Lifecycle: 'draft', FloorID: null, Name: 'Desk'},
        {PlaceId: branchB, LegacyAreaListID: 5, IdentityKind: 'service', Lifecycle: 'draft', FloorID: null, Name: 'Desk'},
        {PlaceId: legacy, LegacyAreaListID: 6, IdentityKind: 'legacy_unknown', Lifecycle: 'published', FloorID: 'L1', Name: 'Desk'}
    ];
    const registry = [{FloorId: floor1, LegacyFloorKey: 'L1'}, {FloorId: floor2, LegacyFloorKey: 'L2'}];
    const snapshot: Snapshot = {
        source: [{SourceKey: sourceKey, SourceArtifactId: sourceId, IsPublished: true}],
        places,
        information: [{AreaListID: 1, Phone: 'private-content'}],
        taxonomy: {categories: [], subcategories: [], assignments: [{AreaListID: 1, SubCategoryID: 42}]},
        floors: {registry, translations: []},
        bindings: {
            geometry: places.map(place => ({PlaceId: place.PlaceId.toUpperCase(), SourceArtifactId: sourceId,
                SourceAreaListID: place.LegacyAreaListID, SourceMappedinID: null, IsCurrent: true, ReleaseState: 'published',
                FloorId: registry.find(floor => floor.LegacyFloorKey === place.FloorID)?.FloorId ?? null})),
            floors: registry.map(floor => ({FloorId: floor.FloorId, SourceFloorKey: floor.LegacyFloorKey,
                SourceArtifactId: sourceId, ReleaseState: 'published'})),
            occupancy: [{ServicePlaceId: service.toUpperCase(), PhysicalPlaceId: room.toUpperCase(),
                SourceArtifactId: sourceId.toUpperCase(), IsCurrent: true}]
        },
        aliases: [],
        operations: [{PhysicalPlaceId: room, RestrictionType: 'closed', Reason: 'private-restriction', IsActive: true}],
        providerGenerations: []
    };
    edit?.(snapshot);
    return verifyRelease(buildRelease({releaseId, siteId: 'default', label: 'WP08 test', createdBy: 'test',
        createdAt: '2026-11-19T00:00:00.000Z', restoredFromReleaseId: null, snapshot}));
}

const query = (operation = 'split', fromPlaceIds = service, toPlaceIds = `${branchA},${branchB}`,
    expectedManifestSha256 = 'ab'.repeat(32)) => ({sourceKey, expectedManifestSha256, operation, fromPlaceIds, toPlaceIds});

function preview(release: ReturnType<typeof fixture>, operation: string, from: string, to: string) {
    return buildPlaceChangePreview(release, validate(query(operation, from, to, release.manifestSha256)));
}

test('validates exact CSV queries and normalizes UUID and digest case in selection order', () => {
    const input = query('split', service.toUpperCase(), `${branchB},${branchA.toUpperCase()}`, 'AB'.repeat(32));
    assert.deepEqual(validate(Object.assign(Object.create(null), input)), {
        sourceKey, expectedManifestSha256: 'ab'.repeat(32), operation: 'split',
        fromPlaceIds: [service], toPlaceIds: [branchB, branchA]
    });
    const five = [branchA, branchB, room, nextRoom, legacy].join(',');
    assert.equal(validate(query('split', service, five)).toPlaceIds.length, 5);
    assert.equal(validate(query('merge', five, service)).fromPlaceIds.length, 5);
    assert.equal(validate(query('move', service, room)).operation, 'move');
});

test('rejects invalid UUIDs, duplicates, overlap, query shapes and operation cardinalities with PlaceReadError', () => {
    const input = query();
    const {operation, ...incomplete} = input;
    const six = [branchA, branchB, room, nextRoom, legacy, missing].join(',');
    for (const value of [null, [], {}, incomplete, Object.create(input), {...input, apply: 'true'},
        {...input, sourceKey: 'other'}, {...input, sourceKey: [sourceKey]}, {...input, expectedManifestSha256: 'short'},
        {...input, expectedManifestSha256: [input.expectedManifestSha256]}, {...input, operation: ['split']},
        {...input, toPlaceIds: [branchA, branchB]}, {...input, toPlaceIds: {0: branchA, 1: branchB}},
        {...input, fromPlaceIds: 'not-a-uuid'}, {...input, fromPlaceIds: service.replace('-4abc-', '-0abc-')},
        query(operation, service, `${branchA},`), query(operation, service, `${branchA}, ${branchB}`),
        query(operation, service, `${branchA},${branchA.toUpperCase()}`), query(operation, service, `${service.toUpperCase()},${branchB}`),
        query('delete'), query('split', service, branchA), query('split', service, six),
        query('split', `${service},${room}`), query('merge', branchA, service), query('merge', six, service),
        query('merge', `${branchA},${branchA.toUpperCase()}`, service),
        query('merge', `${branchA},${branchB}`, `${service},${room}`), query('move', service, `${room},${nextRoom}`)]) {
        assert.throws(() => validate(value), error => error instanceof PlaceReadError && error.status === 400);
    }
    assert.throws(() => validate({...input, fromPlaceIds: 'invalid'}), {code: 'INVALID_PLACE_ID'});
});

test('split proposes two explicitly selected typed service drafts even when they share a name', () => {
    const release = fixture();
    const before = structuredClone(release);
    const result = preview(release, 'split', service, `${branchB},${branchA}`);
    assert.deepEqual(result.from, [{placeId: service, name: 'Service', identityKind: 'service',
        lifecycle: 'published', floorKey: null, areaListId: 1}]);
    assert.deepEqual(result.to, [
        {placeId: branchB, name: 'Desk', identityKind: 'service', lifecycle: 'draft', floorKey: null, areaListId: 5},
        {placeId: branchA, name: 'Desk', identityKind: 'service', lifecycle: 'draft', floorKey: null, areaListId: 4}
    ]);
    assert.deepEqual(result.relations, [
        {fromPlaceId: service, toPlaceId: branchB, kind: 'split'},
        {fromPlaceId: service, toPlaceId: branchA, kind: 'split'}
    ]);
    assert.equal(result.occupancy, null);
    for (const code of ['CANDIDATE_REQUIRED', 'ANCHORS_REQUIRED', 'REFERENCE_REVIEW_REQUIRED', 'APPLY_NOT_IMPLEMENTED']) {
        assert.ok(result.blockers.some(blocker => blocker.code === code));
        if (code === 'PLACE_NOT_IN_SNAPSHOT') {
            assert.equal(result.blockers.find(blocker => blocker.code === code)?.placeId, missing);
        }
    }
    assert.equal(result.mode, 'staging-place-change-preview');
    assert.equal(result.sourceKey, sourceKey);
    assert.equal(result.operation, 'split');
    assert.equal(result.releaseId, release.releaseId);
    assert.equal(result.manifestSha256, release.manifestSha256);
    assert.equal(result.readOnly, true);
    assert.equal(result.applyAllowed, false);
    assert.equal(result.navigationAllowed, false);
    assert.doesNotMatch(JSON.stringify(result), /private-content|private-restriction|SubCategoryID|MappedinID/);
    assert.deepEqual(release, before);
});

test('merge proposes one typed relation per selected source', () => {
    const result = preview(fixture(), 'merge', `${branchA},${branchB}`, service);
    assert.deepEqual(result.relations, [
        {fromPlaceId: branchA, toPlaceId: service, kind: 'merge'},
        {fromPlaceId: branchB, toPlaceId: service, kind: 'merge'}
    ]);
    assert.equal(result.occupancy, null);
    assert.ok(result.blockers.some(blocker => blocker.code === 'CANDIDATE_REQUIRED'));
});

test('unknown, unclassified, unverified and mixed identities suppress the entire proposal', () => {
    const release = fixture();
    for (const [to, code, found] of [
        [`${branchA},${missing}`, 'PLACE_NOT_IN_SNAPSHOT', [branchA]],
        [`${branchA},${legacy}`, 'LEGACY_UNKNOWN_IDENTITY', [branchA, legacy]],
        [`${branchA},${room}`, 'SAME_IDENTITY_KIND_REQUIRED', [branchA, room]]
    ] as const) {
        const result = preview(release, 'split', service, to);
        assert.deepEqual(result.to.map(place => place.placeId), found);
        assert.deepEqual(result.relations, []);
        assert.equal(result.occupancy, null);
        assert.ok(result.blockers.some(blocker => blocker.code === code));
    }
    const untyped = fixture(snapshot => { snapshot.places[4].IdentityKind = 'unexpected'; });
    const result = preview(untyped, 'split', service, `${branchA},${branchB}`);
    assert.deepEqual(result.relations, []);
    assert.ok(result.blockers.some(blocker => blocker.code === 'UNVERIFIED_PLACE_IDENTITY'));
    const retired = fixture(snapshot => { snapshot.places[4].Lifecycle = 'retired'; });
    const retiredResult = preview(retired, 'split', service, `${branchA},${branchB}`);
    assert.deepEqual(retiredResult.relations, []);
    assert.equal(retiredResult.blockers.find(blocker => blocker.code === 'PLACE_LIFECYCLE_UNAVAILABLE')?.placeId, branchB);
});

test('move reads only verified current occupancy in the selected source and reports its physical floors', () => {
    const release = fixture(snapshot => {
        snapshot.bindings.occupancy.push(
            {ServicePlaceId: service, PhysicalPlaceId: nextRoom, SourceArtifactId: id(20), IsCurrent: true},
            {ServicePlaceId: service, PhysicalPlaceId: nextRoom, SourceArtifactId: sourceId, IsCurrent: false},
            {ServicePlaceId: branchA, PhysicalPlaceId: nextRoom, SourceArtifactId: sourceId, IsCurrent: true}
        );
    });
    const result = preview(release, 'move', service, nextRoom);
    assert.deepEqual(result.occupancy, {servicePlaceId: service, currentPhysicalPlaceIds: [room],
        proposedPhysicalPlaceId: nextRoom});
    assert.deepEqual(result.relations, []);
    assert.deepEqual(result.from.map(place => [place.placeId, place.floorKey]), [[service, null]]);
    assert.deepEqual(result.to.map(place => [place.placeId, place.floorKey]), [[nextRoom, 'L2']]);
    const anchors = result.blockers.find(blocker => blocker.code === 'ANCHORS_REQUIRED');
    assert.match(anchors?.detail ?? '', /current physical floor.*L1.*target physical floor.*L2/i);
    assert.doesNotMatch(JSON.stringify(result), /private-restriction|RestrictionType/);
});

test('move suppresses invalid roles, absent occupancy evidence, orphan occupancy and a same-room move', () => {
    const release = fixture();
    const noCurrent = fixture(snapshot => { snapshot.bindings.occupancy[0].IsCurrent = false; });
    const orphan = fixture(snapshot => { snapshot.bindings.occupancy[0].PhysicalPlaceId = missing; });
    for (const [selected, from, to, code] of [
        [release, room, nextRoom, 'MOVE_IDENTITY_KIND_REQUIRED'],
        [release, service, branchA, 'MOVE_IDENTITY_KIND_REQUIRED'],
        [release, legacy, nextRoom, 'LEGACY_UNKNOWN_IDENTITY'],
        [noCurrent, service, nextRoom, 'CURRENT_OCCUPANCY_REQUIRED'],
        [orphan, service, nextRoom, 'UNVERIFIED_CURRENT_OCCUPANCY'],
        [release, service, room, 'TARGET_ALREADY_OCCUPIED_BY_SERVICE']
    ] as const) {
        const result = preview(selected, 'move', from, to);
        assert.equal(result.occupancy, null);
        assert.deepEqual(result.relations, []);
        assert.ok(result.blockers.some(blocker => blocker.code === code));
    }
});

test('move shows every verified current physical Place and flags multiple current bindings for review', () => {
    const alternate = id(18);
    const release = fixture(snapshot => {
        snapshot.places.push({...snapshot.places[1], PlaceId: alternate, LegacyAreaListID: 18});
        snapshot.bindings.geometry.push({...snapshot.bindings.geometry[1], PlaceId: alternate, SourceAreaListID: 18});
        snapshot.bindings.occupancy.unshift({ServicePlaceId: service, PhysicalPlaceId: alternate,
            SourceArtifactId: sourceId, IsCurrent: true});
    });
    const result = preview(release, 'move', service, nextRoom);
    assert.deepEqual(result.occupancy?.currentPhysicalPlaceIds, [room, alternate]);
    assert.ok(result.blockers.some(blocker => blocker.code === 'MULTIPLE_CURRENT_OCCUPANCIES'));
    assert.deepEqual(result.from.map(place => place.placeId), [service]);
    assert.deepEqual(result.to.map(place => place.placeId), [nextRoom]);
});

test('preview rejects stale manifest evidence and releases outside the validated source', () => {
    const release = fixture();
    assert.throws(() => buildPlaceChangePreview(release, validate(query())),
        {status: 409, code: 'STALE_RELEASE_MANIFEST'});
    const input = validate(query('split', service, `${branchA},${branchB}`, release.manifestSha256));
    assert.throws(() => buildPlaceChangePreview(release, {...input, sourceKey: 'different-source'}),
        {status: 409, code: 'RELEASE_SOURCE_MISMATCH'});
});

test('preview digest uses the canonical response and changes with the manifest or selected edges', () => {
    const release = fixture();
    const result = preview(release, 'split', service, `${branchA},${branchB}`);
    const {previewSha256, ...body} = result;
    assert.equal(previewSha256, hashJson(body));
    assert.match(previewSha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(preview(release, 'split', service.toUpperCase(), `${branchA},${branchB.toUpperCase()}`), result);
    assert.notEqual(preview(release, 'merge', `${branchA},${branchB}`, service).previewSha256, previewSha256);
    const changed = fixture(snapshot => { snapshot.information[0].Phone = 'different-private-content'; });
    assert.notEqual(preview(changed, 'split', service, `${branchA},${branchB}`).previewSha256, previewSha256);
});
