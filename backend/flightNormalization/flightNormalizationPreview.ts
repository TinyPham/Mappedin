import {
    reconcileFlightEvents,
    type CanonicalFlightStatus,
    type FlightCodeRegistry,
    type ReconciledFlightEvents
} from './flightNormalization';
import { ReleaseError } from '../releases/manifest';

const FIXTURE_KEYS = ['schemaVersion', 'siteId', 'channelId', 'scenarioId', 'registry', 'events'];
const REGISTRY_KEYS = ['airport', 'terminal', 'gate', 'checkIn', 'belt', 'status'] as const;
const CANONICAL_STATUSES = {
    SCHEDULED: true, DELAYED: true, CHECKIN_OPEN: true, BOARDING: true, LAST_CALL: true,
    CLOSED: true, DEPARTED: true, LANDED: true, CANCELLED: true, BAGGAGE_LOADING: true, BAGGAGE_DONE: true
} satisfies Record<CanonicalFlightStatus, true>;

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(value: object, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(value, key);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
    return Object.keys(value).length === keys.length && keys.every(key => hasOwn(value, key));
}

function isScenarioRegistry(value: unknown): value is FlightCodeRegistry {
    if (!isRecord(value) || !hasExactKeys(value, REGISTRY_KEYS)) return false;
    return REGISTRY_KEYS.every(kind => {
        const dictionary = value[kind];
        if (!isRecord(dictionary)) return false;
        const entries = Object.entries(dictionary);
        return entries.length <= 64 && entries.every(([code, target]) =>
            /^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(code) && typeof target === 'string' &&
            (kind === 'status' ? hasOwn(CANONICAL_STATUSES, target) : /^demo-[a-z0-9][a-z0-9-]{0,58}$/.test(target)));
    });
}

function reconcileScenario(inputs: readonly unknown[], registry: FlightCodeRegistry): ReconciledFlightEvents {
    const result = reconcileFlightEvents(inputs, registry);
    if (!result.quarantined.some(item => item.issues[0]?.code === 'EVENT_ID_CONFLICT')) return result;

    // The normal reconciler removes ID collisions before comparing revision data.
    // Compare the same valid events with unique IDs to expose any hidden revision conflicts.
    const quarantined = new Map(result.quarantined.map(item => [item.index, item]));
    const revisionInputs = inputs.map((event, index) => {
        const code = quarantined.get(index)?.issues[0]?.code;
        return isRecord(event) && (!code || code === 'EVENT_ID_CONFLICT' || code === 'REVISION_CONFLICT')
            ? { ...event, eventId: `preview-${index}` }
            : null;
    });
    const hiddenConflicts = reconcileFlightEvents(revisionInputs, registry).quarantined.filter(item =>
        item.issues[0]?.code === 'REVISION_CONFLICT' && !quarantined.has(item.index));
    if (!hiddenConflicts.length) return result;

    for (const item of hiddenConflicts) quarantined.set(item.index, item);
    const safeInputs = inputs.map((event, index) => quarantined.has(index) ? null : event);
    return {
        ...reconcileFlightEvents(safeInputs, registry),
        quarantined: [...quarantined.values()].sort((a, b) => a.index - b.index)
    };
}

/** Reconcile one ephemeral JSON fixture in a server-assigned, simulated namespace. */
export function previewFlightNormalization(fixture: unknown) {
    if (!isRecord(fixture) || !hasExactKeys(fixture, FIXTURE_KEYS) || fixture.schemaVersion !== 1 ||
        fixture.siteId !== 'default' || (fixture.channelId !== 'staging' && fixture.channelId !== 'internal-test') ||
        typeof fixture.scenarioId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(fixture.scenarioId) ||
        !Array.isArray(fixture.events) || fixture.events.length < 1 || fixture.events.length > 100 ||
        !isScenarioRegistry(fixture.registry)) {
        throw new ReleaseError(400, 'INVALID_FIXTURE', 'Expected a version 1 staging scenario fixture with a bounded DEMO registry and event batch.');
    }

    const { siteId, channelId, scenarioId, registry, events } = fixture;
    const sourceNamespace = `simulated/site-${siteId}/${channelId}/flights/wp15/${scenarioId}`;
    const inputs = events.map(event => isRecord(event) ? {
        ...event,
        sourceNamespace: hasOwn(event, 'sourceNamespace') ? null : sourceNamespace
    } : event);
    const result = reconcileScenario(inputs, registry);

    return {
        schemaVersion: 1,
        mode: 'preview-only',
        watermark: 'DEMO',
        siteId, channelId, scenarioId, sourceNamespace,
        safety: { willConnect: false, willWrite: false, willActivate: false },
        ...result,
        quarantined: result.quarantined.map(({ index, issues }) => ({
            index,
            issues: issues.map(issue => issue.code === 'SCHEMA_DRIFT' ? { ...issue, field: 'unknownField' } : issue)
        }))
    } as const;
}
