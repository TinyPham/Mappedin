import assert from 'node:assert/strict';
import test from 'node:test';
import { PlaceReadError } from '../places/placeRepository';
import type * as Model from './floorPlanningModel';

function model(): typeof Model {
    try {
        return require('./floorPlanningModel');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
        assert.fail('floorPlanningModel must implement the floor planning contract');
    }
}

function expectError(action: () => unknown, status: number, code: string) {
    assert.throws(action, (error: unknown) => {
        assert.ok(error instanceof PlaceReadError);
        assert.equal(error.status, status);
        assert.equal(error.code, code);
        return true;
    });
}

const buildingId = 'abcdef01-1234-4234-8234-123456789001';
const otherBuildingId = 'abcdef01-1234-4234-8234-123456789002';
const floorId = 'abcdef01-1234-4234-8234-123456789003';
const otherFloorId = 'abcdef01-1234-4234-8234-123456789004';

const buildingData = { code: 'T_1', nameVi: 'Nhà ga 1', nameEn: null };
const camera = { latitude: -90, longitude: 180, zoom: 24, heading: 359.5, pitch: 85 };
const floorData: Omit<Model.Floor, 'floorId' | 'archived'> = {
    buildingId,
    code: 'B-1',
    nameVi: 'Tầng hầm 1',
    nameEn: 'Basement 1',
    kind: 'basement',
    role: 'service',
    sortOrder: 0,
    elevationMeters: -4.25,
    visibleInPreview: true,
    camera
};
const building = { buildingId, ...buildingData, archived: false };
const floor = { floorId, ...floorData, archived: false };
const otherBuilding = { ...building, buildingId: otherBuildingId, code: 'T2' };
const archivedFloor = { ...floor, archived: true, visibleInPreview: false };
const planningDocument = () => structuredClone({ buildings: [building], floors: [floor] });

test('validates an empty document and normalizes codes and UUIDs, preserving explicit numeric values and order', () => {
    const { validateFloorPlanningDocument } = model();
    assert.deepEqual(validateFloorPlanningDocument({ buildings: [], floors: [] }), { buildings: [], floors: [] });
    const input = planningDocument();
    input.buildings[0].code = 't_1';
    input.buildings[0].buildingId = buildingId.toUpperCase();
    input.floors[0].code = 'b-1';
    input.floors[0].buildingId = buildingId.toUpperCase();
    input.floors[0].floorId = floorId.toUpperCase();
    input.floors.push({ ...floor, floorId: otherFloorId, code: 'm1', kind: 'mezzanine', camera: null });
    const output = validateFloorPlanningDocument(input);
    assert.deepEqual(output, {
        buildings: [building],
        floors: [floor, { ...floor, floorId: otherFloorId, code: 'M1', kind: 'mezzanine', camera: null }]
    });
    assert.equal(input.floors[0].code, 'b-1');
    assert.notEqual(output.floors[0].camera, input.floors[0].camera);
});

test('rejects missing fields, unknown fields, and non-JSON records or lists in a persisted document', () => {
    const { validateFloorPlanningDocument } = model();
    for (const input of [
        null, [], { buildings: [] }, { ...planningDocument(), geometry: null },
        { buildings: [Object.create(building)], floors: [] },
        { buildings: [{ ...building, [Symbol('archived')]: false }], floors: [] },
        { buildings: Array(1), floors: [] },
        { buildings: Object.assign([building], { extra: true }), floors: [] },
        { buildings: [building], floors: [{ ...floor, elevationMeters: undefined }] },
        { buildings: [building], floors: [{ ...floor, liveVisibility: true }] },
        { buildings: [building], floors: [{ ...floor, camera: { ...camera, center: [] } }] }
    ]) {
        expectError(() => validateFloorPlanningDocument(input), 400, 'INVALID_FLOOR_PLANNING_DOCUMENT');
    }
});

test('rejects invalid UUIDs, ASCII codes, names and boolean values', () => {
    const { validateFloorPlanningDocument } = model();
    const patches = [
        { buildingId: buildingId + '\n' }, { buildingId: '00000000-0000-0000-0000-000000000000' },
        { code: '_T' }, { code: 'T Bắc' }, { code: 'ß' }, { code: ' T' }, { code: 'T\n' },
        { code: 'T'.repeat(33) }, { nameVi: null }, { nameVi: '  ' }, { nameVi: 'T'.repeat(201) },
        { nameEn: '' }, { archived: 0 }
    ];
    for (const patch of patches) {
        expectError(() => validateFloorPlanningDocument({ buildings: [{ ...building, ...patch }], floors: [] }),
            400, 'INVALID_FLOOR_PLANNING_DOCUMENT');
    }
});

test('requires explicit floor enums, safe nonnegative integer order, finite or null elevation, and preview boolean', () => {
    const { validateFloorPlanningDocument } = model();
    for (const patch of [
        { kind: 'roof' }, { role: 'boarding' }, { sortOrder: -1 }, { sortOrder: 0.5 },
        { sortOrder: Number.MAX_SAFE_INTEGER + 1 }, { sortOrder: '1' },
        { elevationMeters: Infinity }, { elevationMeters: NaN }, { visibleInPreview: 1 }
    ]) {
        expectError(() => validateFloorPlanningDocument({ buildings: [building], floors: [{ ...floor, ...patch }] }),
            400, 'INVALID_FLOOR_PLANNING_DOCUMENT');
    }
    const nullableElevation = { ...floor, kind: 'standard', sortOrder: 10, elevationMeters: null };
    assert.deepEqual(validateFloorPlanningDocument({ buildings: [building], floors: [nullableElevation] }).floors,
        [nullableElevation]);
});

test('enforces camera bounds on all five finite coordinates', () => {
    const { validateFloorPlanningDocument } = model();
    const withCamera = (value: unknown) => ({ buildings: [building], floors: [{ ...floor, camera: value }] });
    const otherEndpoints = { latitude: 90, longitude: -180, zoom: 0, heading: 0, pitch: 0 };
    assert.deepEqual(validateFloorPlanningDocument(withCamera(otherEndpoints)).floors[0].camera, otherEndpoints);
    for (const patch of [
        { latitude: -90.1 }, { latitude: 90.1 }, { longitude: -180.1 }, { longitude: 180.1 },
        { zoom: -0.1 }, { zoom: 24.1 }, { heading: -0.1 }, { heading: 360 },
        { pitch: -0.1 }, { pitch: 85.1 }, { latitude: NaN }, { longitude: Infinity },
        { zoom: '1' }, { heading: undefined }
    ]) {
        expectError(() => validateFloorPlanningDocument(withCamera({ ...camera, ...patch })),
            400, 'INVALID_FLOOR_PLANNING_DOCUMENT');
    }
});

test('requires unique normalized IDs within each collection', () => {
    const { validateFloorPlanningDocument } = model();
    expectError(() => validateFloorPlanningDocument({
        buildings: [building, { ...otherBuilding, buildingId: buildingId.toUpperCase() }], floors: []
    }), 409, 'DUPLICATE_BUILDING_ID');
    expectError(() => validateFloorPlanningDocument({
        buildings: [building], floors: [floor, { ...archivedFloor, floorId: floorId.toUpperCase(), code: 'G' }]
    }), 409, 'DUPLICATE_FLOOR_ID');
});

test('reserves archived codes and scopes floor code uniqueness to the building', () => {
    const { validateFloorPlanningDocument } = model();
    expectError(() => validateFloorPlanningDocument({
        buildings: [building, { ...otherBuilding, code: 't_1', archived: true }], floors: []
    }), 409, 'DUPLICATE_BUILDING_CODE');
    expectError(() => validateFloorPlanningDocument({
        buildings: [building], floors: [archivedFloor, { ...floor, floorId: otherFloorId, code: 'b-1' }]
    }), 409, 'DUPLICATE_FLOOR_CODE');
    const valid = { buildings: [building, otherBuilding], floors: [archivedFloor,
        { ...floor, floorId: otherFloorId, buildingId: otherBuildingId }] };
    assert.deepEqual(validateFloorPlanningDocument(valid), valid);
});

test('requires parents for archived floors too, permits only archived floors under archived buildings, and keeps archives hidden', () => {
    const { validateFloorPlanningDocument } = model();
    const archivedBuilding = { ...building, archived: true };
    const valid = { buildings: [archivedBuilding], floors: [archivedFloor] };
    assert.deepEqual(validateFloorPlanningDocument(valid), valid);
    expectError(() => validateFloorPlanningDocument({ buildings: [], floors: [archivedFloor] }),
        409, 'FLOOR_BUILDING_NOT_FOUND');
    expectError(() => validateFloorPlanningDocument({ buildings: [archivedBuilding], floors: [{ ...floor, visibleInPreview: false }] }),
        409, 'BUILDING_ARCHIVED');
    expectError(() => validateFloorPlanningDocument({ buildings: [building], floors: [{ ...floor, archived: true }] }),
        409, 'ARCHIVED_FLOOR_VISIBLE');
});

function uuid(index: number) {
    return `abcdef01-1234-4234-8234-${index.toString().padStart(12, '0')}`;
}

function fullDocument() {
    return {
        buildings: Array.from({ length: 100 }, (_, index) =>
            ({ ...building, buildingId: uuid(100 + index), code: `T${index}` })),
        floors: Array.from({ length: 500 }, (_, index) =>
            ({ ...floor, floorId: uuid(1000 + index), buildingId: uuid(100), code: `F${index}` }))
    };
}

test('caps persisted collections at 100 buildings and 500 floors including archives', () => {
    const { validateFloorPlanningDocument } = model();
    const full = fullDocument();
    assert.deepEqual(validateFloorPlanningDocument(full), full);
    expectError(() => validateFloorPlanningDocument({ ...full, buildings: [...full.buildings, { ...building, archived: true }] }),
        409, 'FLOOR_PLANNING_LIMIT_EXCEEDED');
    expectError(() => validateFloorPlanningDocument({
        ...full, floors: [...full.floors, { ...archivedFloor, buildingId: uuid(100) }]
    }), 409, 'FLOOR_PLANNING_LIMIT_EXCEEDED');
});

function changeValidator() {
    const validate = model().validateFloorPlanningChange;
    assert.equal(typeof validate, 'function', 'the change validator must be exported');
    return validate;
}

test('validates all six change kinds with canonical IDs and a fresh copy of the full metadata', () => {
    const validate = changeValidator();
    for (const kind of ['create-building', 'update-building']) {
        assert.deepEqual(validate({ kind, id: buildingId.toUpperCase(), data: { ...buildingData, code: 't_1' } }),
            { kind, id: buildingId, data: buildingData });
    }
    for (const kind of ['create-floor', 'update-floor']) {
        const input = { kind, id: floorId.toUpperCase(), data: { ...floorData, buildingId: buildingId.toUpperCase(), code: 'b-1' } };
        const change = validate(input);
        assert.deepEqual(change, { kind, id: floorId, data: floorData });
        assert.ok('data' in change && change.data && 'camera' in change.data);
        assert.notEqual(change.data.camera, input.data.camera);
    }
    assert.deepEqual(validate({ kind: 'archive-floor', id: floorId }), { kind: 'archive-floor', id: floorId });
    assert.deepEqual(validate({ kind: 'archive-building', id: buildingId }), { kind: 'archive-building', id: buildingId });
});

test('rejects incomplete changes, unknown keys, identity or lifecycle writes, and data on archives', () => {
    const validate = changeValidator();
    for (const change of [
        null, { kind: 'restore-floor', id: floorId }, { kind: 'archive-floor', id: 'F1' },
        { kind: 'archive-floor', id: floorId, data: undefined },
        { kind: 'archive-building', id: buildingId, data: null },
        { kind: 'create-building', id: buildingId, revision: 1, data: buildingData },
        { kind: 'create-building', id: buildingId, data: { ...buildingData, buildingId } },
        { kind: 'update-building', id: buildingId, data: { code: buildingData.code } },
        { kind: 'update-building', id: buildingId, data: { ...buildingData, archived: false } },
        { kind: 'create-floor', id: floorId },
        { kind: 'create-floor', id: floorId, data: { ...floorData, sortOrder: undefined } },
        { kind: 'update-floor', id: floorId, data: { ...floorData, floorId: otherFloorId } },
        { kind: 'update-floor', id: floorId, data: { ...floorData, liveVisibility: false } },
        { kind: 'update-floor', id: floorId, data: { ...floorData, camera: { ...camera, heading: 360 } } }
    ]) {
        expectError(() => validate(change), 400, 'INVALID_FLOOR_PLANNING_CHANGE');
    }
});

test('projects draft creation and metadata edits without modifying the original document or changing identity', () => {
    const {projectFloorPlanningChange,validateFloorPlanningChange}=model();
    const original=planningDocument();
    const created=projectFloorPlanningChange(original,validateFloorPlanningChange({
        kind:'create-building',id:otherBuildingId,data:{...buildingData,code:'T2'}
    }));
    assert.equal(created.before,null);
    const rename=projectFloorPlanningChange(created.document,validateFloorPlanningChange({
        kind:'update-floor',id:floorId,data:{...floorData,nameVi:'Tên mới',code:'M1'}
    }));
    assert.deepEqual(rename.before,floor);
    assert.equal(rename.document.floors[0].floorId,floorId);
    assert.equal(rename.document.floors[0].code,'M1');
    assert.deepEqual(original,planningDocument());
    expectError(()=>projectFloorPlanningChange(created.document,validateFloorPlanningChange({
        kind:'update-floor',id:floorId,data:{...floorData,buildingId:otherBuildingId}
    })),409,'FLOOR_BUILDING_IMMUTABLE');
});

test('keeps archive history, hides archived floors, and requires active floors to archive before the parent', () => {
    const {projectFloorPlanningChange,validateFloorPlanningChange}=model();
    const initial=planningDocument();
    const archiveFloor=validateFloorPlanningChange({kind:'archive-floor',id:floorId});
    const archiveBuilding=validateFloorPlanningChange({kind:'archive-building',id:buildingId});
    expectError(()=>projectFloorPlanningChange(initial,archiveBuilding),409,'BUILDING_HAS_ACTIVE_FLOORS');
    expectError(()=>projectFloorPlanningChange(initial,{...archiveFloor,id:otherFloorId}),404,'PLANNED_FLOOR_NOT_FOUND');
    const archived=projectFloorPlanningChange(initial,archiveFloor);
    assert.deepEqual(archived.after,archivedFloor);
    assert.equal(projectFloorPlanningChange(archived.document,archiveBuilding).document.buildings[0].archived,true);
    expectError(()=>projectFloorPlanningChange(archived.document,archiveFloor),409,'PLANNED_FLOOR_ARCHIVED');
});
