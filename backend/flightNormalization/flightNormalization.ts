/**
 * Opt-in, pure WP15 normalization boundary. Providers supply an explicit registry
 * and timestamps with offsets. This module neither reads live feeds nor writes data.
 */
export type FlightDirection = 'A' | 'D';
export type CanonicalFlightStatus =
  | 'SCHEDULED' | 'DELAYED' | 'CHECKIN_OPEN' | 'BOARDING' | 'LAST_CALL'
  | 'CLOSED' | 'DEPARTED' | 'LANDED' | 'CANCELLED'
  | 'BAGGAGE_LOADING' | 'BAGGAGE_DONE';

export type OperationalCodeKind = 'airport' | 'terminal' | 'gate' | 'checkIn' | 'belt';

export interface FlightCodeRegistry {
  readonly airport: Readonly<Record<string, string>>;
  readonly terminal: Readonly<Record<string, string>>;
  readonly gate: Readonly<Record<string, string>>;
  readonly checkIn: Readonly<Record<string, string>>;
  readonly belt: Readonly<Record<string, string>>;
  readonly status: Readonly<Record<string, CanonicalFlightStatus>>;
}

export interface OperationalCode {
  readonly code: string;
  readonly entityId: string;
}

export interface NormalizedFlightEvent {
  readonly sourceNamespace: string;
  readonly eventId: string;
  readonly revision: number;
  readonly effectiveAt: string;
  readonly flightKey: string;
  readonly operationalDate: string;
  readonly flightNumber: string;
  readonly codeshares: readonly string[];
  readonly direction: FlightDirection;
  readonly originAirport: OperationalCode;
  readonly destinationAirport: OperationalCode;
  readonly status: CanonicalFlightStatus;
  readonly times: {
    readonly scheduled: string;
    readonly estimated: string | null;
    readonly actual: string | null;
  };
  readonly terminal: OperationalCode | null;
  readonly gate: OperationalCode | null;
  readonly checkIn: OperationalCode | null;
  readonly belt: OperationalCode | null;
}

export type QuarantineCode =
  | 'INVALID_INPUT' | 'INVALID_TIME' | 'UNKNOWN_CODE' | 'UNKNOWN_STATUS'
  | 'SCHEMA_DRIFT' | 'EVENT_ID_CONFLICT' | 'REVISION_CONFLICT';
export interface QuarantineIssue {
  readonly field: string;
  readonly code: QuarantineCode;
}
export type NormalizationResult =
  | { readonly kind: 'accepted'; readonly event: NormalizedFlightEvent }
  | { readonly kind: 'quarantined'; readonly issues: readonly QuarantineIssue[] };

export interface QuarantinedFlightEvent {
  readonly index: number;
  readonly issues: readonly QuarantineIssue[];
}
export interface ReconciledFlightEvents {
  readonly history: readonly NormalizedFlightEvent[];
  readonly latest: readonly NormalizedFlightEvent[];
  readonly duplicates: readonly number[];
  readonly stale: readonly number[];
  readonly quarantined: readonly QuarantinedFlightEvent[];
}

const CANONICAL_STATUSES: readonly string[] = [
  'SCHEDULED', 'DELAYED', 'CHECKIN_OPEN', 'BOARDING', 'LAST_CALL',
  'CLOSED', 'DEPARTED', 'LANDED', 'CANCELLED', 'BAGGAGE_LOADING', 'BAGGAGE_DONE'
];
const FIELD_NAMES = new Set([
  'sourceNamespace', 'eventId', 'revision', 'effectiveAt', 'operationalDate',
  'flightNumber', 'codeshares', 'direction', 'originAirport', 'destinationAirport',
  'statusCode', 'scheduled', 'estimated', 'actual', 'terminal', 'gate', 'checkIn', 'belt'
]);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function civilDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1900 && year <= 9999 && month >= 1 && month <= 12
    && day >= 1 && day <= days[month - 1];
}

function utcDateMillis(date: string): number {
  const [year, month, day] = date.split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}

function normalizeId(value: unknown, max = 128): string | null {
  if (typeof value !== 'string' || value.length > max) return null;
  const normalized = value.trim();
  return normalized.length > 0 && /^[A-Za-z0-9][A-Za-z0-9_./:-]*$/.test(normalized) ? normalized : null;
}

function flightNumber(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 20) return null;
  const normalized = value.trim().toUpperCase();
  const parts = /^([A-Z0-9]{2,3})\s?(\d{1,4}[A-Z]?)$/.exec(normalized);
  return parts ? parts[1] + parts[2] : null;
}

function codeText(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 32) return null;
  const normalized = value.trim().toUpperCase();
  return /^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(normalized) ? normalized : null;
}

/** Explicit offset is required. Bare local clock strings are always rejected. */
function timestamp(value: unknown, operationalDate?: string): string | null {
  if (!record(value)) return null;
  const keys = Object.keys(value);
  let localDate: string;
  let time: string;
  let offset: number;
  let milliseconds = 0;

  if (keys.length === 1 && typeof value.timestamp === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(?:\.(\d{1,3}))?(Z|([+-])([01]\d|2[0-3]):([0-5]\d))$/.exec(value.timestamp);
    if (!match || !civilDate(match[1])) return null;
    localDate = match[1];
    time = `${match[2]}:${match[3]}:${match[4]}`;
    milliseconds = Number((match[5] ?? '').padEnd(3, '0'));
    const hours = Number(match[8] ?? 0);
    const minutes = Number(match[9] ?? 0);
    if (hours > (match[7] === '-' ? 12 : 14) || (hours === 14 && minutes !== 0)) return null;
    offset = match[6] === 'Z' ? 0 : (match[7] === '-' ? -1 : 1) * (hours * 60 + minutes);
  } else if (operationalDate && keys.length === 3
    && Object.prototype.hasOwnProperty.call(value, 'time')
    && Object.prototype.hasOwnProperty.call(value, 'dayOffset')
    && Object.prototype.hasOwnProperty.call(value, 'utcOffsetMinutes')
    && typeof value.time === 'string'
    && Number.isInteger(value.dayOffset) && (value.dayOffset as number) >= -2
    && (value.dayOffset as number) <= 3
    && Number.isInteger(value.utcOffsetMinutes) && (value.utcOffsetMinutes as number) >= -720
    && (value.utcOffsetMinutes as number) <= 840) {
    const match = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/.exec(value.time);
    if (!match) return null;
    const date = new Date(utcDateMillis(operationalDate));
    date.setUTCDate(date.getUTCDate() + Number(value.dayOffset));
    localDate = date.toISOString().slice(0, 10);
    time = `${match[1]}:${match[2]}:${match[3] ?? '00'}`;
    offset = Number(value.utcOffsetMinutes);
  } else {
    return null;
  }

  if (operationalDate) {
    const distance = (utcDateMillis(localDate) - utcDateMillis(operationalDate)) / 86400000;
    if (distance < -2 || distance > 3) return null;
  }
  const [hours, minutes, seconds] = time.split(':').map(Number);
  const date = new Date(utcDateMillis(localDate) + (hours * 3600 + minutes * 60 + seconds) * 1000
    + milliseconds - offset * 60000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Unknown operational codes never resolve to a nearest place or model. */
export function normalizeFlightEvent(input: unknown, registry: FlightCodeRegistry): NormalizationResult {
  const issues: QuarantineIssue[] = [];
  const issue = (field: string, code: QuarantineCode) => {
    if (issues.length < 16) issues.push({ field, code });
  };
  if (!record(input)) return { kind: 'quarantined', issues: [{ field: 'record', code: 'INVALID_INPUT' }] };
  for (const key of Object.keys(input).sort()) {
    if (!FIELD_NAMES.has(key)) issue(/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(key) ? key : 'unknownField', 'SCHEMA_DRIFT');
  }

  const sourceNamespace = normalizeId(input.sourceNamespace);
  if (!sourceNamespace || !/^(observed|simulated)\//.test(sourceNamespace)) issue('sourceNamespace', 'INVALID_INPUT');
  const eventId = normalizeId(input.eventId);
  if (!eventId) issue('eventId', 'INVALID_INPUT');
  const revision = input.revision;
  if (!Number.isSafeInteger(revision) || (revision as number) < 1) issue('revision', 'INVALID_INPUT');
  const operationalDate = input.operationalDate;
  if (!civilDate(operationalDate)) issue('operationalDate', 'INVALID_INPUT');
  const number = flightNumber(input.flightNumber);
  if (!number) issue('flightNumber', 'INVALID_INPUT');
  const direction = input.direction;
  if (direction !== 'A' && direction !== 'D') issue('direction', 'INVALID_INPUT');

  const shares: string[] = [];
  if (input.codeshares !== undefined) {
    if (!Array.isArray(input.codeshares) || input.codeshares.length > 32) {
      issue('codeshares', 'INVALID_INPUT');
    } else {
      for (const value of input.codeshares) {
        const share = flightNumber(value);
        if (!share) issue('codeshares', 'INVALID_INPUT');
        else if (share !== number && !shares.includes(share)) shares.push(share);
      }
    }
  }
  shares.sort();

  const lookup = (kind: OperationalCodeKind, field: string, value: unknown, required = false): OperationalCode | null => {
    if (!required && (value === null || value === undefined)) return null;
    const code = codeText(value);
    if (!code) { issue(field, 'INVALID_INPUT'); return null; }
    const dictionary = registry && registry[kind];
    const entityId = dictionary && Object.prototype.hasOwnProperty.call(dictionary, code) ? dictionary[code] : null;
    if (!normalizeId(entityId)) { issue(field, 'UNKNOWN_CODE'); return null; }
    return { code, entityId: entityId! };
  };
  const originAirport = lookup('airport', 'originAirport', input.originAirport, true);
  const destinationAirport = lookup('airport', 'destinationAirport', input.destinationAirport, true);
  if (originAirport && destinationAirport && originAirport.entityId === destinationAirport.entityId) issue('route', 'INVALID_INPUT');
  const terminal = lookup('terminal', 'terminal', input.terminal);
  const gate = lookup('gate', 'gate', input.gate);
  const checkIn = lookup('checkIn', 'checkIn', input.checkIn);
  const belt = lookup('belt', 'belt', input.belt);

  const rawStatus = codeText(input.statusCode);
  const status = rawStatus && registry && registry.status
    && Object.prototype.hasOwnProperty.call(registry.status, rawStatus) ? registry.status[rawStatus] : null;
  if (!status || !CANONICAL_STATUSES.includes(status)) issue('statusCode', 'UNKNOWN_STATUS');
  const scheduled = civilDate(operationalDate) ? timestamp(input.scheduled, operationalDate) : null;
  if (!scheduled) issue('scheduled', 'INVALID_TIME');
  const estimated = input.estimated == null ? null
    : civilDate(operationalDate) ? timestamp(input.estimated, operationalDate) : null;
  if (input.estimated != null && !estimated) issue('estimated', 'INVALID_TIME');
  const actual = input.actual == null ? null
    : civilDate(operationalDate) ? timestamp(input.actual, operationalDate) : null;
  if (input.actual != null && !actual) issue('actual', 'INVALID_TIME');
  const effectiveAt = timestamp({ timestamp: input.effectiveAt });
  if (!effectiveAt) issue('effectiveAt', 'INVALID_TIME');

  if (issues.length) return { kind: 'quarantined', issues };
  return { kind: 'accepted', event: {
    sourceNamespace: sourceNamespace!, eventId: eventId!, revision: revision as number,
    effectiveAt: effectiveAt!,
    flightKey: JSON.stringify([sourceNamespace, operationalDate, direction, number,
      originAirport!.entityId, destinationAirport!.entityId]),
    operationalDate: operationalDate as string, flightNumber: number!, codeshares: shares,
    direction: direction as FlightDirection, originAirport: originAirport!, destinationAirport: destinationAirport!,
    status: status as CanonicalFlightStatus,
    times: { scheduled: scheduled!, estimated, actual }, terminal, gate, checkIn, belt
  } };
}

/**
 * Reject ambiguous duplicate IDs/revisions before ordering. Revision is the
 * upstream authority, not arrival order or effectiveAt wall time. An optional
 * baseline makes already-applied revisions stale on replay.
 */
export function reconcileFlightEvents(
  inputs: readonly unknown[],
  registry: FlightCodeRegistry,
  baselineRevisions: Readonly<Record<string, number>> = {}
): ReconciledFlightEvents {
  const quarantined: QuarantinedFlightEvent[] = [];
  const candidates: { index: number; event: NormalizedFlightEvent }[] = [];
  inputs.forEach((input, index) => {
    const result = normalizeFlightEvent(input, registry);
    if (result.kind === 'quarantined') quarantined.push({ index, issues: result.issues });
    else candidates.push({ index, event: result.event });
  });

  const conflicts = new Map<number, QuarantineIssue>();
  const checkConflicts = (groupKey: (item: typeof candidates[number]) => string,
    fingerprint: (event: NormalizedFlightEvent) => string, code: QuarantineCode) => {
    const groups = new Map<string, typeof candidates>();
    for (const candidate of candidates) {
      if (conflicts.has(candidate.index)) continue;
      const key = groupKey(candidate);
      const group = groups.get(key) ?? [];
      group.push(candidate);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      if (new Set(group.map(item => fingerprint(item.event))).size > 1) {
        for (const item of group) conflicts.set(item.index, { field: code === 'EVENT_ID_CONFLICT' ? 'eventId' : 'revision', code });
      }
    }
  };
  checkConflicts(item => JSON.stringify([item.event.sourceNamespace, item.event.eventId]),
    event => JSON.stringify(event), 'EVENT_ID_CONFLICT');
  checkConflicts(item => JSON.stringify([item.event.flightKey, item.event.revision]),
    event => JSON.stringify({ ...event, eventId: null }), 'REVISION_CONFLICT');

  for (const [index, issue] of conflicts) quarantined.push({ index, issues: [issue] });
  quarantined.sort((a, b) => a.index - b.index);

  const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  const ordered = candidates.filter(item => !conflicts.has(item.index)).sort((a, b) =>
    compareText(a.event.flightKey, b.event.flightKey)
    || a.event.revision - b.event.revision
    || compareText(a.event.eventId, b.event.eventId)
    || a.index - b.index);
  const history: NormalizedFlightEvent[] = [];
  const latest = new Map<string, NormalizedFlightEvent>();
  const duplicates: number[] = [];
  const stale: number[] = [];
  const seenRevisions = new Set<string>();
  for (const { index, event } of ordered) {
    const key = JSON.stringify([event.flightKey, event.revision]);
    const baseline = Object.prototype.hasOwnProperty.call(baselineRevisions, event.flightKey)
      ? baselineRevisions[event.flightKey] : 0;
    if (Number.isSafeInteger(baseline) && event.revision <= baseline) { stale.push(index); continue; }
    if (seenRevisions.has(key)) { duplicates.push(index); continue; }
    seenRevisions.add(key);
    history.push(event);
    latest.set(event.flightKey, event);
  }
  return { history, latest: [...latest.values()], duplicates, stale, quarantined };
}
