import { buildReadOnlyProbePlan, parseProviderProfile, validateProfileRevision, type ProviderProfile } from './providerProfile';

type FixtureRow = Readonly<Record<string, string | number | boolean | null>>;

export type FixtureProviderSample = Readonly<{
    observedAtMs: number;
    receivedAtMs: number;
    rows: readonly FixtureRow[];
}>;

export type FixtureProviderGeneration = Readonly<{
    namespace: string;
    profileId: string;
    revision: number;
    mappingVersion: number;
    sourceKind: 'simulated';
}>;

export type FixtureProviderRead = { generation: FixtureProviderGeneration } & (
    | { state: 'unavailable' }
    | ({ state: 'stale' } & Omit<FixtureProviderSample, 'rows'>)
    | ({ state: 'fresh' } & FixtureProviderSample)
);

export class FixtureProviderGenerationError extends Error {
    constructor(readonly code: 'FIXTURE_PROFILE_REQUIRED' | 'GENERATION_INACTIVE' |
        'INVALID_FRESHNESS_LIMIT' | 'INVALID_FIXTURE_SAMPLE', message: string) {
        super(message);
    }
}

type GenerationState = {
    profile: ProviderProfile;
    generation: FixtureProviderGeneration;
    maxAgeMs: number;
    sample?: FixtureProviderSample;
    inFlight: number;
    drained: Promise<void>;
    resolveDrained: () => void;
};

function isTimestamp(value: number): boolean {
    return Number.isSafeInteger(value) && value >= 0;
}

function snapshotRow(row: FixtureRow): FixtureRow {
    const message = 'Fixture rows must be plain records of scalar values.';
    if (!row || typeof row !== 'object') {
        throw new FixtureProviderGenerationError('INVALID_FIXTURE_SAMPLE', message);
    }
    const prototype = Object.getPrototypeOf(row);
    if (prototype !== Object.prototype && prototype !== null) {
        throw new FixtureProviderGenerationError('INVALID_FIXTURE_SAMPLE', message);
    }
    const fields = Object.entries(row);
    if (fields.some(([, value]) => value !== null && typeof value !== 'string' &&
        typeof value !== 'boolean' && !Number.isFinite(value))) {
        throw new FixtureProviderGenerationError('INVALID_FIXTURE_SAMPLE', message);
    }
    return Object.freeze(Object.fromEntries(fields));
}

/** Holds one profile's simulated fixture revisions in memory, with no provider I/O. */
export class FixtureProviderGenerations {
    private active?: GenerationState;

    constructor(private readonly now: () => number = Date.now) {}

    activate(input: unknown, maxAgeMs: number): {
        generation: FixtureProviderGeneration;
        previousDrained: Promise<void> | null;
    } {
        const profile = parseProviderProfile(input);
        if (profile.adapter.type !== 'fixture' || profile.sourceKind !== 'simulated') {
            throw new FixtureProviderGenerationError('FIXTURE_PROFILE_REQUIRED', 'Only simulated fixture profiles can be activated.');
        }
        if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) {
            throw new FixtureProviderGenerationError('INVALID_FRESHNESS_LIMIT', 'Fixture freshness requires a positive age limit in milliseconds.');
        }

        const previous = this.active;
        if (previous) validateProfileRevision(previous.profile, profile);
        const generation: FixtureProviderGeneration = Object.freeze({
            namespace: buildReadOnlyProbePlan(profile).namespace,
            profileId: profile.profileId,
            revision: profile.revision,
            mappingVersion: profile.mappingVersion,
            sourceKind: profile.sourceKind
        });
        let resolveDrained!: () => void;
        const drained = new Promise<void>(resolve => { resolveDrained = resolve; });
        this.active = { profile, generation, maxAgeMs, inFlight: 0, drained, resolveDrained };
        if (previous?.inFlight === 0) previous.resolveDrained();
        return { generation, previousDrained: previous?.drained ?? null };
    }

    /** Publish a local fixture sample against the namespace that produced it. */
    publish(namespace: string, sample: FixtureProviderSample): void {
        const active = this.active;
        if (!active || active.generation.namespace !== namespace) {
            throw new FixtureProviderGenerationError('GENERATION_INACTIVE', 'The fixture generation is inactive.');
        }
        const { observedAtMs, receivedAtMs, rows } = sample;
        const now = this.now();
        const previous = active.sample;
        if (!isTimestamp(observedAtMs) || !isTimestamp(receivedAtMs) || !isTimestamp(now) ||
            observedAtMs > receivedAtMs || receivedAtMs > now ||
            (previous && (observedAtMs < previous.observedAtMs || receivedAtMs < previous.receivedAtMs)) ||
            !Array.isArray(rows) || rows.length > active.profile.policy.maxRecords) {
            throw new FixtureProviderGenerationError('INVALID_FIXTURE_SAMPLE', 'Invalid fixture sample timestamps or row count.');
        }
        active.sample = { observedAtMs, receivedAtMs, rows: Object.freeze(Array.from(rows, snapshotRow)) };
    }

    /** Pin the snapshot at admission until the local read callback settles. */
    async withActive<T>(read: (result: FixtureProviderRead) => T | PromiseLike<T>): Promise<T> {
        const active = this.active;
        if (!active) {
            throw new FixtureProviderGenerationError('GENERATION_INACTIVE', 'The fixture generation is inactive.');
        }
        active.inFlight++;
        try {
            return await read(this.readSnapshot(active));
        } finally {
            active.inFlight--;
            if (this.active !== active && active.inFlight === 0) active.resolveDrained();
        }
    }

    private readSnapshot({ generation, sample, maxAgeMs }: GenerationState): FixtureProviderRead {
        const now = this.now();
        if (!sample || !isTimestamp(now) || now < sample.receivedAtMs) {
            return { generation, state: 'unavailable' };
        }
        const { observedAtMs, receivedAtMs, rows } = sample;
        if (now - observedAtMs > maxAgeMs) {
            return { generation, state: 'stale', observedAtMs, receivedAtMs };
        }
        return { generation, state: 'fresh', observedAtMs, receivedAtMs, rows };
    }
}
