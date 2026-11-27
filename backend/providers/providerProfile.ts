/** WP14 staging contract. This module validates and describes providers without opening connections. */
export type ProviderDomain = 'flights' | 'flight-paths' | 'operations' | 'outdoor-routing';
export type SourceKind = 'observed' | 'reference' | 'simulated';
export type TransformOperator = 'identity' | 'trim' | 'uppercase' | 'iso8601';
export type ProviderField = { target: string; source: string; operator: TransformOperator };

type AdapterCommon = { version: 1; resourceKey: string; secretGeneration: number };
export type ProviderAdapter =
    | (AdapterCommon & { type: 'sql-readonly'; connectionSecretRef: string })
    | (AdapterCommon & { type: 'https-json'; authSecretRef: string })
    | (AdapterCommon & { type: 'fixture' });

export type ProviderProfile = {
    schemaVersion: 1;
    profileId: string;
    revision: number;
    mappingVersion: number;
    siteId: 'default';
    channelId: 'staging' | 'internal-test';
    dataDomain: ProviderDomain;
    sourceKind: SourceKind;
    adapter: ProviderAdapter;
    fields: ProviderField[];
    policy: { timeoutMs: number; minIntervalMs: number; maxRecords: number; maxRetries: number };
};

type CatalogEntry = {
    type: ProviderAdapter['type']; domain: ProviderDomain; sourceKind: SourceKind;
    sourceFields: readonly string[];
};

// Keys are capabilities, not SQL text or caller-provided URLs. Execution adapters must
// independently bind a key to audited, parameterized, read-only templates before use.
const RESOURCE_CATALOG: Readonly<Record<string, CatalogEntry>> = Object.freeze({
    'acis-flight-read-v1': {
        type: 'sql-readonly', domain: 'flights', sourceKind: 'observed',
        // Only aliases exposed by the audited ACIS flight SELECT projection.
        sourceFields: ['FlightId', 'FlightNo', 'FlightDate', 'ArrDep', 'Route', 'ScheduledDateTime',
            'EstimatedDateTime', 'ActualDateTime', 'FIDS_Remark', 'OperationalStatus',
            'AGATE', 'DGATE', 'Belt', 'CkiRow']
    },
    'flight-track-read-v1': {
        type: 'https-json', domain: 'flight-paths', sourceKind: 'observed',
        sourceFields: ['FlightId', 'Lat', 'Lon', 'Timestamp', 'AltitudeMeters']
    },
    'flight-fixture-v1': {
        type: 'fixture', domain: 'flights', sourceKind: 'simulated',
        sourceFields: ['FlightNo', 'FlightDate', 'AGATE', 'DGATE', 'Belt', 'CkiRow',
            'ScheduledDateTime', 'Status']
    },
    'operations-fixture-v1': {
        type: 'fixture', domain: 'operations', sourceKind: 'simulated',
        sourceFields: ['PlaceCode', 'Status', 'EffectiveAt']
    },
    'outdoor-tiles-read-v1': {
        type: 'https-json', domain: 'outdoor-routing', sourceKind: 'reference',
        sourceFields: ['TileKey', 'ObservedAt']
    }
});

const ALLOWED_TARGETS: Record<ProviderDomain, readonly string[]> = {
    flights: ['flightNumber', 'flightDate', 'eventKey', 'scheduledTime', 'status', 'gateCode', 'counterCode', 'beltCode'],
    'flight-paths': ['flightKey', 'latitude', 'longitude', 'observedAt'],
    operations: ['placeCode', 'status', 'effectiveAt'],
    'outdoor-routing': ['tileKey', 'observedAt']
};
const REQUIRED_TARGETS: Record<ProviderDomain, readonly string[]> = {
    flights: ['flightNumber', 'flightDate'],
    'flight-paths': ['flightKey', 'latitude', 'longitude'],
    operations: ['placeCode', 'status'],
    'outdoor-routing': ['tileKey']
};
const OPERATORS: readonly TransformOperator[] = ['identity', 'trim', 'uppercase', 'iso8601'];
const TEXT_OPERATORS: readonly TransformOperator[] = ['identity', 'trim', 'uppercase'];
const DATE_OPERATORS: readonly TransformOperator[] = ['identity', 'iso8601'];
const DATE_TARGETS = new Set(['flightDate', 'scheduledTime', 'observedAt', 'effectiveAt']);
const NUMERIC_TARGETS = new Set(['latitude', 'longitude']);
const CIVIL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const OFFSET_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const MAX_FIXTURE_VALUE_LENGTH = 256;
const SECRET_REFERENCE = /^vault:\/\/providers\/[a-z][a-z0-9-]{1,47}\/[a-z][a-z0-9-]{1,47}$/;
const SOURCE_FIELD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const PROFILE_ID = /^[a-z][a-z0-9-]{2,63}$/;

export class ProviderProfileError extends Error {
    readonly status = 400;
    readonly code = 'INVALID_PROVIDER_PROFILE';
    constructor(message: string) { super(message); }
}

function invalid(field: string): never {
    // Error messages describe schema fields only. Never echo user input or secret references.
    throw new ProviderProfileError(`Invalid or unsupported ${field}.`);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

function objectWithKeys(value: unknown, keys: readonly string[], field: string): Record<string, unknown> {
    if (!isPlainRecord(value) || Object.keys(value).some(key => !keys.includes(key))) invalid(field);
    return value;
}

function oneOf<T extends string>(value: unknown, choices: readonly T[], field: string): T {
    if (typeof value !== 'string' || !choices.includes(value as T)) invalid(field);
    return value as T;
}

function integer(value: unknown, low: number, high: number, field: string): number {
    if (!Number.isSafeInteger(value) || (value as number) < low || (value as number) > high) invalid(field);
    return value as number;
}

export function parseProviderProfile(value: unknown): ProviderProfile {
    const input = objectWithKeys(value, ['schemaVersion', 'profileId', 'revision', 'mappingVersion',
        'siteId', 'channelId', 'dataDomain', 'sourceKind', 'adapter', 'fields', 'policy'], 'profile');
    if (input.schemaVersion !== 1) invalid('schemaVersion');
    if (typeof input.profileId !== 'string' || !PROFILE_ID.test(input.profileId)) invalid('profileId');
    const revision = integer(input.revision, 1, 2147483646, 'revision');
    const mappingVersion = integer(input.mappingVersion, 1, 2147483646, 'mappingVersion');
    if (input.siteId !== 'default') invalid('siteId');
    const channelId = oneOf(input.channelId, ['staging', 'internal-test'] as const, 'channelId');
    const dataDomain = oneOf(input.dataDomain, Object.keys(ALLOWED_TARGETS) as ProviderDomain[], 'dataDomain');
    const sourceKind = oneOf(input.sourceKind, ['observed', 'reference', 'simulated'] as const, 'sourceKind');

    const rawAdapter = objectWithKeys(input.adapter, ['type', 'version', 'resourceKey', 'secretGeneration',
        'connectionSecretRef', 'authSecretRef'], 'adapter');
    const type = oneOf(rawAdapter.type, ['sql-readonly', 'https-json', 'fixture'] as const, 'adapter.type');
    if (rawAdapter.version !== 1) invalid('adapter.version');
    if (typeof rawAdapter.resourceKey !== 'string' ||
        !Object.prototype.hasOwnProperty.call(RESOURCE_CATALOG, rawAdapter.resourceKey)) invalid('adapter.resourceKey');
    const catalog = RESOURCE_CATALOG[rawAdapter.resourceKey];
    if (catalog.type !== type || catalog.domain !== dataDomain || catalog.sourceKind !== sourceKind)
        invalid('adapter.resourceKey');
    const secretGeneration = integer(rawAdapter.secretGeneration, 1, 2147483646, 'adapter.secretGeneration');
    let adapter: ProviderAdapter;
    if (type === 'sql-readonly') {
        if ('authSecretRef' in rawAdapter || typeof rawAdapter.connectionSecretRef !== 'string' ||
            !SECRET_REFERENCE.test(rawAdapter.connectionSecretRef)) invalid('adapter.connectionSecretRef');
        adapter = { type, version: 1, resourceKey: rawAdapter.resourceKey, secretGeneration,
            connectionSecretRef: rawAdapter.connectionSecretRef };
    } else if (type === 'https-json') {
        if ('connectionSecretRef' in rawAdapter || typeof rawAdapter.authSecretRef !== 'string' ||
            !SECRET_REFERENCE.test(rawAdapter.authSecretRef)) invalid('adapter.authSecretRef');
        adapter = { type, version: 1, resourceKey: rawAdapter.resourceKey, secretGeneration,
            authSecretRef: rawAdapter.authSecretRef };
    } else {
        if ('connectionSecretRef' in rawAdapter || 'authSecretRef' in rawAdapter || secretGeneration !== 1)
            invalid('adapter.fixture');
        adapter = { type, version: 1, resourceKey: rawAdapter.resourceKey, secretGeneration };
    }

    if (!Array.isArray(input.fields) || input.fields.length < 1 || input.fields.length > 16)
        invalid('fields');
    const usedTargets = new Set<string>();
    const fields = input.fields.map((field: unknown) => {
        const row = objectWithKeys(field, ['target', 'source', 'operator'], 'fields');
        const target = oneOf(row.target, ALLOWED_TARGETS[dataDomain], 'fields.target');
        if (usedTargets.has(target)) invalid('fields.target');
        usedTargets.add(target);
        if (typeof row.source !== 'string' || !SOURCE_FIELD.test(row.source) ||
            !catalog.sourceFields.includes(row.source)) invalid('fields.source');
        const operator = oneOf(row.operator, OPERATORS, 'fields.operator');
        const allowedOperators = NUMERIC_TARGETS.has(target) ? ['identity'] :
            DATE_TARGETS.has(target) ? DATE_OPERATORS : TEXT_OPERATORS;
        if (!allowedOperators.includes(operator)) invalid('fields.operator');
        return { target, source: row.source, operator };
    });
    if (REQUIRED_TARGETS[dataDomain].some(target => !usedTargets.has(target))) invalid('fields.required');

    const rawPolicy = objectWithKeys(input.policy,
        ['timeoutMs', 'minIntervalMs', 'maxRecords', 'maxRetries'], 'policy');
    const policy = {
        timeoutMs: integer(rawPolicy.timeoutMs, 250, 5000, 'policy.timeoutMs'),
        minIntervalMs: integer(rawPolicy.minIntervalMs, 30000, 86400000, 'policy.minIntervalMs'),
        maxRecords: integer(rawPolicy.maxRecords, 1, 50, 'policy.maxRecords'),
        maxRetries: integer(rawPolicy.maxRetries, 0, 2, 'policy.maxRetries')
    };
    return { schemaVersion: 1, profileId: input.profileId, revision, mappingVersion,
        siteId: 'default', channelId, dataDomain, sourceKind, adapter, fields, policy };
}

/** Compare two validated revisions before creating a new isolated generation. */
export function validateProfileRevision(previous: ProviderProfile, next: ProviderProfile): void {
    if (previous.profileId !== next.profileId || previous.siteId !== next.siteId ||
        previous.channelId !== next.channelId ||
        previous.dataDomain !== next.dataDomain || previous.sourceKind !== next.sourceKind ||
        previous.adapter.type !== next.adapter.type ||
        previous.adapter.resourceKey !== next.adapter.resourceKey ||
        next.revision <= previous.revision || next.mappingVersion < previous.mappingVersion ||
        next.adapter.secretGeneration < previous.adapter.secretGeneration) invalid('revision transition');
    const oldSecret = 'connectionSecretRef' in previous.adapter ? previous.adapter.connectionSecretRef :
        'authSecretRef' in previous.adapter ? previous.adapter.authSecretRef : null;
    const newSecret = 'connectionSecretRef' in next.adapter ? next.adapter.connectionSecretRef :
        'authSecretRef' in next.adapter ? next.adapter.authSecretRef : null;
    if (oldSecret !== newSecret && next.adapter.secretGeneration <= previous.adapter.secretGeneration)
        invalid('adapter.secretGeneration');
}

/** No I/O, connection creation, persistence, or activation is reachable from this plan. */
export function buildReadOnlyProbePlan(profile: ProviderProfile) {
    const { adapter, policy } = profile;
    return {
        schemaVersion: 1 as const,
        mode: 'plan-only' as const,
        stagingDatabase: 'MappedIn3DModels_STG' as const,
        profileId: profile.profileId,
        revision: profile.revision,
        adapterType: adapter.type,
        resourceKey: adapter.resourceKey,
        dataDomain: profile.dataDomain,
        sourceKind: profile.sourceKind,
        channelId: profile.channelId,
        access: 'read-only' as const,
        requestMethod: adapter.type === 'sql-readonly' ? 'SELECT' as const :
            adapter.type === 'https-json' ? 'GET' as const : 'NONE' as const,
        secretReferences: {
            connection: adapter.type === 'sql-readonly' ? 'configured (masked)' as const : 'absent' as const,
            auth: adapter.type === 'https-json' ? 'configured (masked)' as const : 'absent' as const
        },
        namespace: `site-${profile.siteId}/${profile.channelId}/${profile.sourceKind}/${profile.dataDomain}/` +
            `${profile.profileId}/rev-${profile.revision}/map-${profile.mappingVersion}/` +
            `secret-${adapter.secretGeneration}/${adapter.resourceKey}`,
        policy: { ...policy },
        checks: ['staging-identity', 'secret-ref-access', 'read-only-permission',
            'timeout-and-sample-cap', 'field-mapping', 'freshness-review'],
        safety: { willConnect: false, willWrite: false, willActivate: false }
    };
}

type FixtureMappingIssue = { code: 'INVALID_ROW' } | {
    target: string;
    code: 'MISSING_REQUIRED_FIELD' | 'INVALID_VALUE';
};

function isCivilDate(value: string): boolean {
    if (!CIVIL_DATE.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function mapFixtureValue(value: unknown, { target, operator }: ProviderField): string | null {
    if (typeof value !== 'string' || value.length > MAX_FIXTURE_VALUE_LENGTH || !value.trim()) return null;
    if (target === 'flightDate') return isCivilDate(value) ? value : null;
    if (DATE_TARGETS.has(target)) {
        if (!OFFSET_TIMESTAMP.test(value) || !isCivilDate(value.slice(0, 10))) return null;
        const instant = new Date(value);
        if (!Number.isFinite(instant.getTime())) return null;
        return operator === 'iso8601' ? instant.toISOString() : value;
    }
    if (operator === 'trim') return value.trim();
    if (operator === 'uppercase') return value.toUpperCase();
    return value;
}

/** Accept a plain profile or an opt-in envelope containing synthetic rows. No provider is contacted. */
export function buildProviderProbePreview(input: unknown) {
    if (!isPlainRecord(input) || !Object.prototype.hasOwnProperty.call(input, 'fixtureRows')) {
        return buildReadOnlyProbePlan(parseProviderProfile(input));
    }
    const { profile: rawProfile, fixtureRows } = objectWithKeys(input, ['profile', 'fixtureRows'], 'fixture preview');
    const profile = parseProviderProfile(rawProfile);
    if (profile.adapter.type !== 'fixture') invalid('fixture preview adapter');
    if (!Array.isArray(fixtureRows) || fixtureRows.length < 1 || fixtureRows.length > profile.policy.maxRecords) {
        invalid('fixtureRows');
    }

    const required = REQUIRED_TARGETS[profile.dataDomain];
    const mappedRows: { rowIndex: number; values: Record<string, string> }[] = [];
    const rejectedRows: { rowIndex: number; issues: FixtureMappingIssue[] }[] = [];
    for (const [rowIndex, row] of fixtureRows.entries()) {
        if (!isPlainRecord(row)) {
            rejectedRows.push({ rowIndex, issues: [{ code: 'INVALID_ROW' }] });
            continue;
        }
        const issues: FixtureMappingIssue[] = [];
        const values: Record<string, string> = {};
        for (const field of profile.fields) {
            const { target, source } = field;
            const value = Object.prototype.hasOwnProperty.call(row, source) ? row[source] : undefined;
            if (value === null || value === undefined) {
                if (required.includes(target)) issues.push({ target, code: 'MISSING_REQUIRED_FIELD' });
                continue;
            }
            const mapped = mapFixtureValue(value, field);
            if (mapped === null) issues.push({ target, code: 'INVALID_VALUE' });
            else values[target] = mapped;
        }
        if (issues.length) rejectedRows.push({ rowIndex, issues });
        else mappedRows.push({ rowIndex, values });
    }
    return { ...buildReadOnlyProbePlan(profile), mode: 'fixture-mapping-preview' as const,
        watermark: 'DEMO' as const, rowCount: fixtureRows.length, mappedRows, rejectedRows };
}
