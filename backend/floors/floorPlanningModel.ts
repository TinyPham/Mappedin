import { PlaceReadError } from '../places/placeRepository';

type Camera = {
    latitude: number;
    longitude: number;
    zoom: number;
    heading: number;
    pitch: number;
};

const floorKinds = ['standard', 'mezzanine', 'basement'] as const;
const floorRoles = ['arrival', 'departure', 'transfer', 'concourse', 'service', 'other'] as const;

type BuildingData = {
    code: string;
    nameVi: string;
    nameEn: string | null;
};

type FloorData = BuildingData & {
    buildingId: string;
    kind: typeof floorKinds[number];
    role: typeof floorRoles[number];
    sortOrder: number;
    elevationMeters: number | null;
    visibleInPreview: boolean;
    camera: Camera | null;
};

export type Building = BuildingData & { buildingId: string; archived: boolean };
export type Floor = FloorData & { floorId: string; archived: boolean };
export type FloorPlanningDocument = { buildings: Building[]; floors: Floor[] };
export type FloorPlanningChange =
    | { kind: 'create-building'; id: string; data: BuildingData }
    | { kind: 'update-building'; id: string; data: BuildingData }
    | { kind: 'archive-building'; id: string }
    | { kind: 'create-floor'; id: string; data: FloorData }
    | { kind: 'update-floor'; id: string; data: FloorData }
    | { kind: 'archive-floor'; id: string };

const buildingFields = ['code', 'nameVi', 'nameEn'];
const floorFields = [
    ...buildingFields, 'buildingId', 'kind', 'role', 'sortOrder', 'elevationMeters', 'visibleInPreview', 'camera'
];
const cameraFields = ['latitude', 'longitude', 'zoom', 'heading', 'pitch'];
const maxBuildings = 100;
const maxFloors = 500;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type Invalid = (message: string) => never;

function invalidDocument(message: string): never {
    throw new PlaceReadError(400, 'INVALID_FLOOR_PLANNING_DOCUMENT', message);
}

function invalidChange(message: string): never {
    throw new PlaceReadError(400, 'INVALID_FLOOR_PLANNING_CHANGE', message);
}

function conflict(code: string, message: string): never {
    throw new PlaceReadError(409, code, message);
}

function ownDataProperty(value: object, key: string): boolean {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor?.enumerable === true && 'value' in descriptor;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function exactRecord(value: unknown, fields: string[], label: string, invalid: Invalid): Record<string, unknown> {
    if (!isRecord(value) || Reflect.ownKeys(value).length !== fields.length ||
        !fields.every(field => ownDataProperty(value, field))) {
        invalid(`${label} requires exactly these fields: ${fields.join(', ')}.`);
    }
    return value;
}

function readId(value: unknown, label: string, invalid: Invalid): string {
    if (typeof value !== 'string' || value.length !== 36 || !uuidPattern.test(value)) {
        invalid(`${label} must be a UUID.`);
    }
    return value.toLowerCase();
}

function readName(value: unknown, label: string, invalid: Invalid): string {
    if (typeof value !== 'string' || value.length > 200 || value.trim().length === 0) {
        invalid(`${label} must be nonblank text of at most 200 characters.`);
    }
    return value;
}

function readBoolean(value: unknown, label: string, invalid: Invalid): boolean {
    if (typeof value !== 'boolean') invalid(`${label} must be a boolean.`);
    return value;
}

function readFinite(value: unknown, label: string, invalid: Invalid): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) invalid(`${label} must be a finite number.`);
    return value;
}

function readChoice<T extends string>(value: unknown, choices: readonly T[], label: string, invalid: Invalid): T {
    const choice = choices.find(option => option === value);
    if (choice === undefined) invalid(`${label} must be one of: ${choices.join(', ')}.`);
    return choice;
}

function readCamera(value: unknown, invalid: Invalid): Camera | null {
    if (value === null) return null;

    const camera = exactRecord(value, cameraFields, 'Camera', invalid);
    const latitude = readFinite(camera.latitude, 'latitude', invalid);
    const longitude = readFinite(camera.longitude, 'longitude', invalid);
    const zoom = readFinite(camera.zoom, 'zoom', invalid);
    const heading = readFinite(camera.heading, 'heading', invalid);
    const pitch = readFinite(camera.pitch, 'pitch', invalid);
    if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 ||
        zoom < 0 || zoom > 24 || heading < 0 || heading >= 360 || pitch < 0 || pitch > 85) {
        invalid('Camera coordinates are outside their allowed bounds.');
    }
    return { latitude, longitude, zoom, heading, pitch };
}

function readBuildingData(value: Record<string, unknown>, invalid: Invalid): BuildingData {
    const { code, nameVi, nameEn } = value;
    if (typeof code !== 'string' || code.length > 32 || !/^[A-Za-z0-9]/.test(code) || /[^A-Za-z0-9_-]/.test(code)) {
        invalid('code must contain 1 to 32 ASCII letters, digits, underscores or hyphens and begin with a letter or digit.');
    }
    return {
        code: code.toUpperCase(),
        nameVi: readName(nameVi, 'nameVi', invalid),
        nameEn: nameEn === null ? null : readName(nameEn, 'nameEn', invalid)
    };
}

function readFloorData(value: Record<string, unknown>, invalid: Invalid): FloorData {
    const sortOrder = readFinite(value.sortOrder, 'sortOrder', invalid);
    if (!Number.isSafeInteger(sortOrder) || sortOrder < 0) invalid('sortOrder must be a nonnegative safe integer.');
    return {
        ...readBuildingData(value, invalid),
        buildingId: readId(value.buildingId, 'buildingId', invalid),
        kind: readChoice(value.kind, floorKinds, 'kind', invalid),
        role: readChoice(value.role, floorRoles, 'role', invalid),
        sortOrder,
        elevationMeters: value.elevationMeters === null ? null : readFinite(value.elevationMeters, 'elevationMeters', invalid),
        visibleInPreview: readBoolean(value.visibleInPreview, 'visibleInPreview', invalid),
        camera: readCamera(value.camera, invalid)
    };
}

function checkCount(count: number, max: number, label: string): void {
    if (count > max) conflict('FLOOR_PLANNING_LIMIT_EXCEEDED', `At most ${max} ${label} are allowed.`);
}

function readList<T>(value: unknown, max: number, label: string, read: (item: unknown) => T): T[] {
    if (!Array.isArray(value)) invalidDocument(`${label} must be an array.`);
    checkCount(value.length, max, label);
    if (Reflect.ownKeys(value).length !== value.length + 1) {
        invalidDocument(`${label} must be a dense array without extra fields.`);
    }
    return Array.from({ length: value.length }, (_, index) => {
        if (!ownDataProperty(value, String(index))) invalidDocument(`${label} must contain an entry at index ${index}.`);
        return read(value[index]);
    });
}

function validateRelations({ buildings, floors }: FloorPlanningDocument): void {
    const buildingsById = new Map<string, Building>();
    const buildingCodes = new Set<string>();
    for (const building of buildings) {
        if (buildingsById.has(building.buildingId)) conflict('DUPLICATE_BUILDING_ID', 'Building IDs must be unique.');
        if (buildingCodes.has(building.code)) conflict('DUPLICATE_BUILDING_CODE', 'Building codes must be unique.');
        buildingsById.set(building.buildingId, building);
        buildingCodes.add(building.code);
    }

    const floorIds = new Set<string>();
    const scopedFloorCodes = new Set<string>();
    for (const floor of floors) {
        if (floorIds.has(floor.floorId)) conflict('DUPLICATE_FLOOR_ID', 'Floor IDs must be unique.');
        if (buildingsById.has(floor.floorId)) conflict('PLANNING_ID_IN_USE', 'A building already owns this identity.');
        const parent = buildingsById.get(floor.buildingId);
        if (!parent) conflict('FLOOR_BUILDING_NOT_FOUND', 'Each floor must reference an existing building.');
        if (!floor.archived && parent.archived) conflict('BUILDING_ARCHIVED', 'An active floor requires an active building.');
        if (floor.archived && floor.visibleInPreview) conflict('ARCHIVED_FLOOR_VISIBLE', 'Archived floors must be hidden in preview.');
        const scopedCode = `${floor.buildingId}:${floor.code}`;
        if (scopedFloorCodes.has(scopedCode)) conflict('DUPLICATE_FLOOR_CODE', 'Floor codes must be unique within a building.');
        floorIds.add(floor.floorId);
        scopedFloorCodes.add(scopedCode);
    }
}

export function validateFloorPlanningDocument(value: unknown): FloorPlanningDocument {
    const record = exactRecord(value, ['buildings', 'floors'], 'Floor planning document', invalidDocument);
    const buildings = readList(record.buildings, maxBuildings, 'buildings', item => {
        const building = exactRecord(item, ['buildingId', ...buildingFields, 'archived'], 'Building', invalidDocument);
        return {
            buildingId: readId(building.buildingId, 'buildingId', invalidDocument),
            ...readBuildingData(building, invalidDocument),
            archived: readBoolean(building.archived, 'archived', invalidDocument)
        };
    });
    const floors = readList(record.floors, maxFloors, 'floors', item => {
        const floor = exactRecord(item, ['floorId', ...floorFields, 'archived'], 'Floor', invalidDocument);
        return {
            floorId: readId(floor.floorId, 'floorId', invalidDocument),
            ...readFloorData(floor, invalidDocument),
            archived: readBoolean(floor.archived, 'archived', invalidDocument)
        };
    });
    const document = { buildings, floors };
    validateRelations(document);
    return document;
}

export function validateFloorPlanningChange(value: unknown): FloorPlanningChange {
    if (!isRecord(value) || !ownDataProperty(value, 'kind')) invalidChange('A floor planning change kind is required.');
    const { kind } = value;
    switch (kind) {
        case 'archive-building':
        case 'archive-floor':
            exactRecord(value, ['kind', 'id'], 'Archive change', invalidChange);
            return { kind, id: readId(value.id, 'id', invalidChange) };
        case 'create-building':
        case 'update-building': {
            exactRecord(value, ['kind', 'id', 'data'], 'Building change', invalidChange);
            const id = readId(value.id, 'id', invalidChange);
            const data = exactRecord(value.data, buildingFields, 'Building metadata', invalidChange);
            return { kind, id, data: readBuildingData(data, invalidChange) };
        }
        case 'create-floor':
        case 'update-floor': {
            exactRecord(value, ['kind', 'id', 'data'], 'Floor change', invalidChange);
            const id = readId(value.id, 'id', invalidChange);
            const data = exactRecord(value.data, floorFields, 'Floor metadata', invalidChange);
            return { kind, id, data: readFloorData(data, invalidChange) };
        }
        default:
            invalidChange('Unknown floor planning change kind.');
    }
}

export function projectFloorPlanningChange(
    current:FloorPlanningDocument, requested:FloorPlanningChange
):{document:FloorPlanningDocument;before:Building|Floor|null;after:Building|Floor} {
    const document=validateFloorPlanningDocument(current);
    const change=validateFloorPlanningChange(requested);
    let before:Building|Floor|null=null;
    let after:Building|Floor;
    switch(change.kind) {
        case 'create-building':
            after={buildingId:change.id,...change.data,archived:false};
            document.buildings.push(after);
            break;
        case 'create-floor':
            after={floorId:change.id,...change.data,archived:false};
            document.floors.push(after);
            break;
        case 'update-building':
        case 'archive-building': {
            const index=document.buildings.findIndex(item=>item.buildingId===change.id);
            const previous=document.buildings[index];
            if (!previous) throw new PlaceReadError(404,'PLANNED_BUILDING_NOT_FOUND','Planned building not found.');
            if (previous.archived) conflict('PLANNED_BUILDING_ARCHIVED','The planned building is already archived.');
            before=previous;
            if (change.kind==='archive-building') {
                if (document.floors.some(floor=>floor.buildingId===change.id&&!floor.archived))
                    conflict('BUILDING_HAS_ACTIVE_FLOORS','Archive the planned floors before archiving their building.');
                after={...previous,archived:true};
            } else {
                after={...previous,...change.data};
            }
            document.buildings[index]=after;
            break;
        }
        case 'update-floor':
        case 'archive-floor': {
            const index=document.floors.findIndex(item=>item.floorId===change.id);
            const previous=document.floors[index];
            if (!previous) throw new PlaceReadError(404,'PLANNED_FLOOR_NOT_FOUND','Planned floor not found.');
            if (previous.archived) conflict('PLANNED_FLOOR_ARCHIVED','The planned floor is already archived.');
            before=previous;
            if (change.kind==='update-floor'&&change.data.buildingId!==previous.buildingId)
                conflict('FLOOR_BUILDING_IMMUTABLE','The building of an existing planned floor cannot be changed.');
            const next:Floor=change.kind==='archive-floor'
                ? {...previous,archived:true,visibleInPreview:false}
                : {...previous,...change.data};
            document.floors[index]=next;
            after=next;
            break;
        }
    }
    validateFloorPlanningDocument(document);
    return {document,before,after};
}
