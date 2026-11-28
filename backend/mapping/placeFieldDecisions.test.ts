import assert from 'node:assert/strict';
import test from 'node:test';
import {PLACE_CONTENT_LIMITS} from '../places/placeContentModel';
import {DEFAULT_PLACE_PROFILE_REGISTRY, type PlaceProfileRegistry} from '../places/placeProfileRegistryModel';
import {PlaceReadError} from '../places/placeRepository';
import {buildRelease, type Release, type Snapshot} from '../releases/manifest';
import {buildPlaceChangePreview, validatePlaceChangeQuery} from './placeChangePreview';
import {buildFieldDecisionPreview, validateFieldDecisions} from './placeFieldDecisions';

const sourceKey = 'legacy-import:v1';
const id = (n: number) => `abcdef00-1234-4abc-8def-${n.toString(16).padStart(12, '0')}`;
const [service, branchA, branchB, room, nextRoom, sourceId, releaseId, outside] =
    Array.from({length: 8}, (_, index) => id(index + 1));

function fixture(edit?: (snapshot: Snapshot) => void): Release {
    const places = [
        {PlaceId: service.toUpperCase(), LegacyAreaListID: 1, IdentityKind: 'service', Lifecycle: 'published', VN: 'Quầy dịch vụ', EN: null},
        {PlaceId: branchA, LegacyAreaListID: 2, IdentityKind: 'service', Lifecycle: 'draft', VN: '', EN: 'Branch A'},
        {PlaceId: branchB, LegacyAreaListID: 3, IdentityKind: 'service', Lifecycle: 'draft', VN: 'Chi nhánh B'},
        {PlaceId: room, LegacyAreaListID: 4, IdentityKind: 'physical', Lifecycle: 'published', VN: 'Old room'},
        {PlaceId: nextRoom, LegacyAreaListID: 5, IdentityKind: 'physical', Lifecycle: 'published', VN: 'New room'}
    ];
    const snapshot: Snapshot = {
        source: [{SourceKey: sourceKey, SourceArtifactId: sourceId, IsPublished: true}],
        places,
        information: [
            {AreaListID: 1, Phone: '', OpeningHours: '09:00–17:00', InformationVI: 'Giới thiệu'},
            {AreaListID: 2, Phone: 'Old phone', OpeningHours: 'Old hours', InformationVI: null},
            {AreaListID: 5, Phone: 'Room phone'}
        ],
        taxonomy: {categories: [], subcategories: [], assignments: []},
        floors: {registry: [], translations: []},
        bindings: {
            geometry: places.map(place => ({PlaceId: place.PlaceId, SourceArtifactId: sourceId,
                SourceAreaListID: place.LegacyAreaListID, FloorId: null, IsCurrent: true, ReleaseState: 'published'})),
            floors: [],
            occupancy: [{ServicePlaceId: service, PhysicalPlaceId: room, SourceArtifactId: sourceId, IsCurrent: true}]
        },
        aliases: [], operations: [], providerGenerations: []
    };
    edit?.(snapshot);
    return buildRelease({releaseId, siteId: 'default', label: 'WP08 test', createdBy: 'test',
        createdAt: '2026-11-19T00:00:00.000Z', restoredFromReleaseId: null, snapshot});
}

function change(release: Release, operation = 'split', fromPlaceIds = service, toPlaceIds = `${branchA},${branchB}`) {
    return buildPlaceChangePreview(release, validatePlaceChangeQuery({sourceKey, operation, fromPlaceIds, toPlaceIds,
        expectedManifestSha256: release.manifestSha256}));
}

const keep = (field: string, targetPlaceId = branchA) => ({field, targetPlaceId, action: 'keep'});
const transfer = (action: 'copy' | 'move', field: string, targetPlaceId = branchA, fromPlaceId = service) =>
    ({field, targetPlaceId, action, fromPlaceId});

const capacity = 'custom.capacity';
const directions = 'custom.directions';
const deskCode = 'custom.desk_code';

function profileFixture(edit?: (profiles: NonNullable<Snapshot['placeProfiles']>) => void): Release {
    const registry: PlaceProfileRegistry = {
        ...structuredClone(DEFAULT_PLACE_PROFILE_REGISTRY),
        fields: [
            {id: 'capacity', label: 'Capacity', type: 'number', required: false, min: 0, max: 50},
            {id: 'directions', label: 'Directions', type: 'localizedText', required: false, maxLength: 100},
            {id: 'desk_code', label: 'Desk code', type: 'text', required: true}
        ]
    };
    return fixture(snapshot => {
        snapshot.placeProfiles = {schemaVersion: 1, registryRevision: 1, registry, places: [
            {placeId: service.toUpperCase(), revision: 1,
                extended: {locales: {}, custom: {capacity: 0, directions: {en: 'Level 2', ja: null}, desk_code: 'S1'}}},
            {placeId: branchA, revision: 1,
                extended: {locales: {}, custom: {capacity: null, directions: {vi: 'Tầng cũ'}, desk_code: 'A1'}}}
        ]};
        edit?.(snapshot.placeProfiles);
    });
}

test('validates up to 85 decisions and normalizes both UUIDs in input order', () => {
    assert.deepEqual(validateFieldDecisions([]), []);
    const first = Object.assign(Object.create(null), transfer('copy', 'Phone', branchA.toUpperCase(), service.toUpperCase()));
    assert.deepEqual(validateFieldDecisions([first, keep('Phone', branchB)]), [transfer('copy', 'Phone'), keep('Phone', branchB)]);
    const full = Array.from({length: 5}, (_, index) => Object.keys(PLACE_CONTENT_LIMITS).map(field => keep(field, id(10 + index)))).flat();
    assert.equal(validateFieldDecisions(full).length, 85);
    assert.throws(() => validateFieldDecisions([...full, keep('Phone')]), {code: 'INVALID_FIELD_DECISIONS'});
});

test('rejects malformed requests, inherited or extra keys and fields outside the content allowlist', () => {
    const valid = keep('VN');
    const invalid = [null, {}, '[]', Array(1), [null], [[]], [Object.create(valid)],
        [{field: 'VN', action: 'keep'}], [{...valid, value: 'replacement'}], [{...valid, [Symbol()]: true}],
        [{...valid, action: 'apply'}], [{...valid, targetPlaceId: 'invalid'}],
        ...['Name', 'NAV', 'FloorID', 'KioskId', 'CategoryID', 'constructor', '__proto__', 'vn'].map(field => [keep(field)])];
    for (const value of invalid) {
        assert.throws(() => validateFieldDecisions(value), error => error instanceof PlaceReadError && error.status === 400);
    }
});

test('requires a source UUID exactly for copy and move, and rejects duplicate target fields after normalization', () => {
    for (const action of ['copy', 'move']) {
        assert.throws(() => validateFieldDecisions([{...keep('VN'), action}]));
        assert.throws(() => validateFieldDecisions([{...keep('VN'), action, fromPlaceId: null}]));
    }
    for (const action of ['keep', 'clear', 'template']) {
        assert.throws(() => validateFieldDecisions([{...keep('VN'), action, fromPlaceId: service}]));
        assert.throws(() => validateFieldDecisions([{...keep('VN'), action, fromPlaceId: undefined}]));
    }
    assert.throws(() => validateFieldDecisions([keep('VN'), transfer('move', 'VN', branchA.toUpperCase())]),
        {status: 400, code: 'DUPLICATE_FIELD_DECISION'});
});

test('projects effective values from place and information rows with exact null and empty values', () => {
    const release = fixture();
    const preview = change(release);
    const decisions = validateFieldDecisions([
        keep('VN'), transfer('copy', 'EN'), transfer('copy', 'Phone'), transfer('move', 'InformationVI', branchB),
        {...keep('OpeningHours'), action: 'clear'}, keep('Phone', branchB), transfer('copy', 'VN', branchB)
    ]);
    const original = structuredClone({release, preview, decisions});
    assert.deepEqual(buildFieldDecisionPreview(release, preview, decisions), {items: [
        {...keep('VN'), before: '', after: ''},
        {...transfer('copy', 'EN'), before: 'Branch A', after: null, sourceBefore: null, sourceAfter: null},
        {...transfer('copy', 'Phone'), before: 'Old phone', after: '', sourceBefore: '', sourceAfter: ''},
        {...transfer('move', 'InformationVI', branchB), before: null, after: 'Giới thiệu', sourceBefore: 'Giới thiệu', sourceAfter: null},
        {...keep('OpeningHours'), action: 'clear', before: 'Old hours', after: null},
        {...keep('Phone', branchB), before: null, after: null},
        {...transfer('copy', 'VN', branchB), before: 'Chi nhánh B', after: 'Quầy dịch vụ', sourceBefore: 'Quầy dịch vụ', sourceAfter: 'Quầy dịch vụ'}
    ], blockers: []});
    assert.deepEqual({release, preview, decisions}, original);
});

test('uses only the preview sides for targets and sources, and blocks templates', () => {
    const release = fixture();
    const result = buildFieldDecisionPreview(release, change(release), validateFieldDecisions([
        keep('Phone', service), keep('VN', outside), transfer('copy', 'EN', branchB, branchA),
        {...keep('InformationVI'), action: 'template'}, keep('Phone')
    ]));
    assert.deepEqual(result.items, [{...keep('Phone'), before: 'Old phone', after: 'Old phone'}]);
    assert.deepEqual(result.blockers.map(blocker => blocker.code), [
        'FIELD_TARGET_OUT_OF_SCOPE', 'FIELD_TARGET_OUT_OF_SCOPE', 'FIELD_SOURCE_OUT_OF_SCOPE', 'FIELD_TEMPLATE_UNAVAILABLE'
    ]);
});

test('a service relocation only previews keep and clear on the retained service PlaceId', () => {
    const release = fixture();
    const result = buildFieldDecisionPreview(release, change(release, 'move', service, nextRoom), validateFieldDecisions([
        transfer('copy', 'VN', nextRoom), {...keep('Phone', nextRoom), action: 'clear'},
        transfer('move', 'VN', service), transfer('copy', 'EN', service), keep('Phone', service),
        {...keep('OpeningHours', service), action: 'clear'}, {...keep('InformationVI', service), action: 'template'}
    ]));
    assert.deepEqual(result.items, [
        {...keep('Phone', service), before: '', after: ''},
        {...keep('OpeningHours', service), action: 'clear', before: '09:00–17:00', after: null}
    ]);
    assert.deepEqual(result.blockers.map(blocker => blocker.code), [
        'FIELD_TARGET_OUT_OF_SCOPE', 'FIELD_TARGET_OUT_OF_SCOPE', 'FIELD_TRANSFER_UNAVAILABLE_FOR_MOVE',
        'FIELD_TRANSFER_UNAVAILABLE_FOR_MOVE', 'FIELD_TEMPLATE_UNAVAILABLE'
    ]);
    const invalidRoles = change(release, 'move', room, nextRoom);
    assert.deepEqual(buildFieldDecisionPreview(release, invalidRoles, validateFieldDecisions([keep('VN', room)])).items, []);
});

test('blocks every conflicting use of a moved source field regardless of request order', () => {
    const release = fixture();
    const preview = change(release);
    const move = transfer('move', 'Phone');
    for (const second of [transfer('copy', 'Phone', branchB), transfer('move', 'Phone', branchB)]) {
        for (const pair of [[move, second], [second, move]]) {
            const independent = transfer('move', 'OpeningHours', branchB);
            const result = buildFieldDecisionPreview(release, preview, validateFieldDecisions([...pair, independent]));
            assert.deepEqual(result.items, [{...independent, before: null, after: '09:00–17:00',
                sourceBefore: '09:00–17:00', sourceAfter: null}]);
            assert.deepEqual(result.blockers.map(blocker => blocker.code), ['FIELD_SOURCE_MOVE_CONFLICT', 'FIELD_SOURCE_MOVE_CONFLICT']);
        }
    }
    const copies = validateFieldDecisions([transfer('copy', 'Phone'), transfer('copy', 'Phone', branchB)]);
    const result = buildFieldDecisionPreview(release, preview, copies);
    assert.equal(result.items.length, 2);
    assert.deepEqual(result.blockers, []);
});

test('merge resolves each transfer from its explicitly selected source', () => {
    const release = fixture();
    const preview = change(release, 'merge', `${branchA},${branchB}`, service);
    const decisions = validateFieldDecisions([transfer('move', 'Phone', service, branchA), transfer('copy', 'VN', service, branchB)]);
    assert.deepEqual(buildFieldDecisionPreview(release, preview, decisions), {items: [
        {...decisions[0], before: '', after: 'Old phone', sourceBefore: 'Old phone', sourceAfter: null},
        {...decisions[1], before: 'Quầy dịch vụ', after: 'Chi nhánh B', sourceBefore: 'Chi nhánh B', sourceAfter: 'Chi nhánh B'}
    ], blockers: []});
});

test('fails closed for ambiguous source or target information and invalid stored text', () => {
    const release = fixture(snapshot => {
        snapshot.information.push({AreaListID: 1, Phone: 'duplicate'}, {AreaListID: 2, Phone: 'duplicate'});
    });
    const result = buildFieldDecisionPreview(release, change(release), validateFieldDecisions([
        transfer('copy', 'VN', branchB), keep('Phone')
    ]));
    assert.deepEqual(result.items, []);
    assert.deepEqual(result.blockers.map(blocker => blocker.code), ['AMBIGUOUS_INFORMATION', 'AMBIGUOUS_INFORMATION']);
    assert.doesNotMatch(JSON.stringify(result), /duplicate|Old phone|Quầy dịch vụ/);
    const invalid = fixture(snapshot => { snapshot.information.push({AreaListID: 3, Phone: 123}); });
    const invalidResult = buildFieldDecisionPreview(invalid, change(invalid), validateFieldDecisions([
        {...keep('Phone', branchB), action: 'clear'}
    ]));
    assert.deepEqual(invalidResult.items, []);
    assert.deepEqual(invalidResult.blockers.map(blocker => blocker.code), ['INVALID_SOURCE_CONTENT']);
});

test('blocks stale preview evidence before exposing text from a different snapshot', () => {
    const release = fixture();
    const changed = fixture(snapshot => { snapshot.information[1].Phone = 'Changed phone'; });
    const result = buildFieldDecisionPreview(changed, change(release), validateFieldDecisions([keep('Phone')]));
    assert.deepEqual(result.items, []);
    assert.deepEqual(result.blockers.map(blocker => blocker.code), ['STALE_RELEASE_MANIFEST']);
});

test('accepts exact whole custom paths and rejects malformed or nested paths', () => {
    const decision = transfer('copy', deskCode);
    assert.deepEqual(validateFieldDecisions([decision]), [decision]);
    assert.throws(() => validateFieldDecisions([decision, keep(deskCode, branchA.toUpperCase())]),
        {code: 'DUPLICATE_FIELD_DECISION'});
    for (const path of ['Custom.capacity', 'custom.Capacity', 'custom.', 'custom.directions.en', 'custom[capacity]',
        'custom.capacity ', 'custom.capacity\n', 'custom.1capacity', `custom.${'a'.repeat(65)}`,
        'custom.__proto__', 'custom.constructor', 'custom.prototype', 'locales.en.name']) {
        assert.throws(() => validateFieldDecisions([keep(path)]), {code: 'INVALID_FIELD_DECISION'});
    }
});

test('projects a typed number and moves a whole localized object without merging or adding locales', () => {
    const release = profileFixture();
    const preview = change(release);
    const decisions = validateFieldDecisions([transfer('copy', capacity), transfer('move', directions)]);
    const original = structuredClone({release, preview, decisions});
    assert.deepEqual(buildFieldDecisionPreview(release, preview, decisions), {items: [
        {...decisions[0], before: null, beforePresent: true, after: 0, afterPresent: true,
            sourceBefore: 0, sourceBeforePresent: true, sourceAfter: 0, sourceAfterPresent: true},
        {...decisions[1], before: {vi: 'Tầng cũ'}, beforePresent: true, after: {en: 'Level 2', ja: null}, afterPresent: true,
            sourceBefore: {en: 'Level 2', ja: null}, sourceBeforePresent: true, sourceAfter: null, sourceAfterPresent: true}
    ], blockers: []});
    assert.deepEqual({release, preview, decisions}, original);
});

test('distinguishes missing rows, exact-case keys and explicit null for keep and clear', () => {
    const release = profileFixture(profiles => {
        const {custom} = profiles.places[1].extended;
        custom.Directions = custom.directions;
        delete custom.directions;
    });
    const decisions = validateFieldDecisions([
        keep(capacity), keep(directions), keep(capacity, branchB), {...keep(directions, branchB), action: 'clear'}
    ]);
    assert.deepEqual(buildFieldDecisionPreview(release, change(release), decisions), {items: [
        {...decisions[0], before: null, beforePresent: true, after: null, afterPresent: true},
        {...decisions[1], before: null, beforePresent: false, after: null, afterPresent: false},
        {...decisions[2], before: null, beforePresent: false, after: null, afterPresent: false},
        {...decisions[3], before: null, beforePresent: false, after: null, afterPresent: true}
    ], blockers: []});
});

test('blocks copy and move from absent sources while transferring an explicit null', () => {
    const release = profileFixture(profiles => {
        profiles.places[0].extended.custom.capacity = null;
        delete profiles.places[0].extended.custom.directions;
    });
    for (const action of ['copy', 'move'] as const) {
        const decisions = validateFieldDecisions([transfer(action, directions), transfer(action, capacity, branchB)]);
        const result = buildFieldDecisionPreview(release, change(release), decisions);
        assert.deepEqual(result.items, [{...decisions[1], before: null, beforePresent: false, after: null, afterPresent: true,
            sourceBefore: null, sourceBeforePresent: true, sourceAfter: null, sourceAfterPresent: true}]);
        assert.deepEqual(result.blockers.map(blocker => blocker.code), ['FIELD_SOURCE_VALUE_MISSING']);
    }
});

test('requires a valid pinned registry definition and never infers a field from stored values', () => {
    const decisions = validateFieldDecisions([keep(capacity), keep('Phone')]);
    const cases = [
        [fixture(), 'FIELD_PROFILE_REGISTRY_UNAVAILABLE'],
        [profileFixture(profiles => { profiles.registry.fields.shift(); }), 'UNKNOWN_CUSTOM_FIELD'],
        [profileFixture(profiles => { profiles.registry.fields[0].max = -1; }), 'INVALID_PROFILE_REGISTRY']
    ] as const;
    for (const [release, code] of cases) {
        const result = buildFieldDecisionPreview(release, change(release), decisions);
        assert.deepEqual(result.items, [{...decisions[1], before: 'Old phone', after: 'Old phone'}]);
        assert.deepEqual(result.blockers.map(blocker => blocker.code), [code]);
    }
});

test('validates stored custom source and target values against the pinned field type and constraints', () => {
    const release = profileFixture(profiles => {
        profiles.places[0].extended.custom.capacity = '12';
        profiles.places[0].extended.custom.directions = {EN: 'Level 2'};
        profiles.places[1].extended.custom.capacity = 51;
    });
    const result = buildFieldDecisionPreview(release, change(release), validateFieldDecisions([
        transfer('copy', capacity, branchB), transfer('move', directions), {...keep(capacity), action: 'clear'}
    ]));
    assert.deepEqual(result.items, []);
    assert.deepEqual(result.blockers.map(blocker => blocker.code), [
        'INVALID_CUSTOM_FIELD_VALUE', 'UNKNOWN_PROFILE_LOCALE', 'INVALID_CUSTOM_FIELD_VALUE'
    ]);
});

test('rejects stored localized aliases instead of rewriting them in the preview', () => {
    const release = profileFixture(profiles => {
        profiles.registry.fields[1].required = true;
        profiles.places[0].extended.custom.directions = {vn: 'Tầng 2'};
    });
    const result = buildFieldDecisionPreview(release, change(release), validateFieldDecisions([transfer('copy', directions)]));
    assert.deepEqual(result.items, []);
    assert.deepEqual(result.blockers.map(blocker => blocker.code), ['INVALID_CUSTOM_FIELD_VALUE']);
});

test('blocks destructive decisions on required custom fields', () => {
    const release = profileFixture(profiles => {
        profiles.registry.fields[1].required = true;
    });
    const preview = change(release);
    const decisions = validateFieldDecisions([
        {...keep(deskCode), action: 'clear'}, transfer('move', deskCode, branchB),
        keep(directions, branchB), transfer('copy', directions)
    ]);
    const result = buildFieldDecisionPreview(release, preview, decisions);
    assert.deepEqual(result.items, [{...decisions[2], before: null, beforePresent: false, after: null, afterPresent: false}]);
    assert.deepEqual(result.blockers.map(blocker => blocker.code), Array(3).fill('REQUIRED_CUSTOM_FIELD'));
    const withNull = profileFixture(profiles => { profiles.places[0].extended.custom.desk_code = null; });
    const nullCopy = buildFieldDecisionPreview(withNull, change(withNull), validateFieldDecisions([transfer('copy', deskCode)]));
    assert.deepEqual(nullCopy.items, []);
    assert.deepEqual(nullCopy.blockers.map(blocker => blocker.code), ['REQUIRED_CUSTOM_FIELD']);

    const merge = change(withNull, 'merge', `${branchA},${branchB}`, service);
    const copy = transfer('copy', deskCode, service, branchA);
    assert.deepEqual(buildFieldDecisionPreview(withNull, merge, validateFieldDecisions([copy])), {items: [
        {...copy, before: null, beforePresent: true, after: 'A1', afterPresent: true,
            sourceBefore: 'A1', sourceBeforePresent: true, sourceAfter: 'A1', sourceAfterPresent: true}
    ], blockers: []});
});
