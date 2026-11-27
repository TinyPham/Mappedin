import type { FlightAirport, FlightDirection, FlightRecord } from './flightModels';

export const REMOTE_FLIGHT_FEED_TIMEOUT_MS = 5000;
export const REMOTE_FLIGHT_FEED_MAX_BYTES = 2 * 1024 * 1024;

export interface RemoteFlightQuery {
  date?: string | null;
  arrDep?: FlightDirection | null;
  search?: string | null;
}

export interface RemoteFlightRecord extends FlightRecord {
  Source: string;
  BaseStation: 'LTH';
  IsLive: false;
  ScheduledDateTime?: string | null;
  EstimatedDateTime?: string | null;
  ActualDateTime?: string | null;
  EIBTDateTime?: string | null;
}

class FeedError extends Error {
  constructor(reason: string) { super(`Remote flight feed: ${reason}`); }
}

function fail(reason: string): never { throw new FeedError(reason); }
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
}
function validDateTime(value: string): boolean {
  // Local ISO strings are LTH wall time. Offsets are preserved, never converted.
  return /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.test(value)
    && validDate(value.slice(0, 10));
}
function positiveId(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) fail(`invalid ${field}`);
  return value;
}
function nullableText(value: unknown, field: string, max = 512): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) fail(`invalid ${field}`);
  return value.trim() || null;
}
function nullableTime(value: unknown, field: string, fullOnly = false): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !(validDateTime(value)
    || (!fullOnly && /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value)))) fail(`invalid ${field}`);
  return value;
}
function boolean(value: unknown, field: string, bit = false): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'boolean') return value;
  if (bit && (value === 0 || value === 1)) return value === 1;
  return fail(`invalid ${field}`);
}

function airport(value: unknown, field: string, expectedCode: string): FlightAirport | null {
  if (value === undefined || value === null) return null;
  if (!object(value) || value.iataCode !== expectedCode) fail(`invalid ${field} airport`);
  const icaoCode = nullableText(value.icaoCode, `${field}.icaoCode`, 4);
  if (icaoCode !== null && !/^[A-Z]{4}$/.test(icaoCode)) fail(`invalid ${field}.icaoCode`);
  const coordinate = (key: string, limit: number): number | null => {
    const v = value[key];
    if (v === undefined || v === null) return null;
    if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > limit) fail(`invalid ${field}.${key}`);
    return v;
  };
  return { iataCode: expectedCode, icaoCode,
    name: nullableText(value.name, `${field}.name`), city: nullableText(value.city, `${field}.city`),
    country: nullableText(value.country, `${field}.country`),
    latitude: coordinate('latitude', 90), longitude: coordinate('longitude', 180) };
}

/** Validate canonical map DTOs; this is deliberately not an arbitrary vendor adapter. */
function normalizeRecord(value: unknown, query?: RemoteFlightQuery): RemoteFlightRecord {
  if (!object(value)) fail('invalid record');
  const FlightId = positiveId(value.FlightId, 'FlightId');
  const FlightNo = nullableText(value.FlightNo, 'FlightNo', 20);
  if (!FlightNo || !/^[A-Z0-9]{2,3}\s?\d{1,4}[A-Z]?$/.test(FlightNo)) fail('invalid FlightNo');
  if (!validDate(value.FlightDate)) fail('invalid FlightDate');
  if (query?.date && value.FlightDate !== query.date) fail('wrong FlightDate');
  if (value.ArrDep !== 'A' && value.ArrDep !== 'D') fail('invalid direction');
  if (query?.arrDep && value.ArrDep !== query.arrDep) fail('wrong direction');
  const route = nullableText(value.Route, 'Route', 7);
  const codes = route && /^([A-Z]{3})-([A-Z]{3})$/.exec(route);
  if (!codes || codes[1] === codes[2]
    || (value.ArrDep === 'A' ? codes[2] !== 'LTH' : codes[1] !== 'LTH')) fail('route must match LTH direction');
  if (value.BaseStation !== undefined && value.BaseStation !== 'LTH') fail('wrong BaseStation');

  const record: Record<string, unknown> = {
    FlightId, FlightNo, FlightDate: value.FlightDate, ArrDep: value.ArrDep, Route: route,
    SourceFlightId: value.SourceFlightId == null ? null : positiveId(value.SourceFlightId, 'SourceFlightId'),
    BaseStation: 'LTH',
    // Transport success and an upstream IsLive flag do not verify freshness.
    Source: value.Source === undefined ? 'remote' : nullableText(value.Source, 'Source', 128),
    IsLive: false
  };
  if (!record.Source) fail('invalid Source');
  boolean(value.IsLive, 'IsLive');
  for (const key of ['Airline', 'Status', 'CheckInIsland', 'CheckInCounterSpec', 'CkiRow', 'APRK', 'EXIT', 'Lobby',
    'AirportMetadataSource', 'OperationalStatus', 'RawStatus', 'PassengerStatusText', 'PassengerStatusTextEn',
    'FLST', 'FIDS_Remark', 'Terminal', 'AirlineName', 'OperationalGateCode', 'OperationalBeltCode']) {
    record[key] = nullableText(value[key], key);
  }
  for (const key of ['Gate', 'AGATE', 'DGATE', 'Belt']) {
    record[key] = value[key] == null ? null : positiveId(value[key], key);
  }
  for (const key of ['ScheduledTime', 'EstimatedTime', 'ActualTime']) record[key] = nullableTime(value[key], key);
  for (const key of ['ScheduledDateTime', 'EstimatedDateTime', 'ActualDateTime', 'EIBTDateTime', 'CreatedAt', 'UpdatedAt']) {
    record[key] = nullableTime(value[key], key, true);
  }
  if (value.TrafficClass != null && value.TrafficClass !== 'domestic' && value.TrafficClass !== 'international') fail('invalid TrafficClass');
  record.TrafficClass = value.TrafficClass ?? null;
  for (const key of ['IsSimulatedCheckIn', 'IsSimulatedGate', 'IsSimulatedBelt']) record[key] = boolean(value[key], key, true);
  for (const key of ['HasCheckInMapping', 'HasGateNavigation', 'HasBeltNavigation']) record[key] = boolean(value[key], key);
  for (const key of ['Gate_MappedinID', 'Belt_MappedinID', 'PrimaryCheckIn_MappedinID']) {
    const id = nullableText(value[key], key, 128);
    if (id && !/^[A-Za-z0-9_:-]+$/.test(id)) fail(`invalid ${key}`);
    record[key] = id;
  }
  if (value.LifecycleStatus != null && typeof value.LifecycleStatus !== 'boolean') fail('invalid LifecycleStatus');
  record.LifecycleStatus = value.LifecycleStatus ?? null;
  record.OriginAirport = airport(value.OriginAirport, 'OriginAirport', codes[1]);
  record.DestinationAirport = airport(value.DestinationAirport, 'DestinationAirport', codes[2]);
  // Whitelist fields; do not reflect unexpected upstream keys into the API.
  return record as unknown as RemoteFlightRecord;
}

function configuredEndpoint(): { url: URL; headers: Record<string, string> } {
  let url: URL;
  try {
    const configured = process.env.FLIGHT_FEED_URL;
    if (!configured || /[\u0000-\u0020\u007f]/.test(configured)) throw new Error();
    url = new URL(configured);
  } catch { return fail('invalid or missing FLIGHT_FEED_URL'); }
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]'
    || /^127(?:\.\d{1,3}){3}$/.test(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))
    || url.username || url.password || url.hash) fail('invalid FLIGHT_FEED_URL; HTTPS required except loopback HTTP');
  const headers: Record<string, string> = { Accept: 'application/json' };
  const token = process.env.FLIGHT_FEED_TOKEN;
  if (token && /[^\x21-\x7e]/.test(token)) fail('invalid FLIGHT_FEED_TOKEN');
  if (token) headers.Authorization = `Bearer ${token}`;
  return { url, headers };
}

function queryParameters(params: RemoteFlightQuery): Required<RemoteFlightQuery> {
  if (!object(params)) fail('invalid query');
  const date = params.date ?? new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
  if (!validDate(date)) fail('invalid date; expected YYYY-MM-DD');
  if (params.arrDep != null && params.arrDep !== 'A' && params.arrDep !== 'D') fail('invalid direction');
  const search = nullableText(params.search, 'search', 256);
  return { date, arrDep: params.arrDep === 'A' ? 'A' : params.arrDep === 'D' ? 'D' : null, search };
}

/** Strictly recognize completeness metadata. Unknown envelopes require an adapter. */
function completePagination(value: unknown, count: number, depth = 0): void {
  if (!object(value) || depth > 2) fail('invalid pagination envelope');
  for (const [key, v] of Object.entries(value)) {
    const field = key.replace(/[_-]/g, '').toLowerCase();
    if (['pagination', 'meta', 'links'].includes(field)) {
      completePagination(v, count, depth + 1);
    } else if (['hasmore', 'hasnextpage', 'hasnext'].includes(field)) {
      if (v !== false) fail('pagination indicates more pages or invalid flag');
    } else if (['next', 'nextpage', 'nextcursor', 'nextpagetoken', 'continuationtoken'].includes(field)) {
      if (v !== null && v !== '') fail('pagination indicates more pages');
    } else if (['total', 'totalcount', 'totalrecords', 'count'].includes(field)) {
      if (!Number.isSafeInteger(v) || v !== count) fail('pagination total does not match complete list');
    } else if (['totalpages', 'pagecount'].includes(field)) {
      if (v !== 1 && !(v === 0 && count === 0)) fail('pagination indicates more pages');
    } else if (['page', 'pageindex', 'currentpage'].includes(field)) {
      if (v !== 1) fail('pagination must start at page 1');
    } else if (['pagesize', 'perpage', 'limit'].includes(field)) {
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0 || v < count) fail('invalid pagination size');
    } else fail('unrecognized pagination/envelope field');
  }
}

async function requestJson(url: URL, headers: Record<string, string>, allowNotFound = false): Promise<{ value: unknown; notFound: boolean }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  // Race each I/O wait against the same deadline: abort alone may not settle
  // a stalled fetch body reader promptly on every supported Node runtime.
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new FeedError('request timeout'));
    }, REMOTE_FLIGHT_FEED_TIMEOUT_MS);
  });
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    response = await Promise.race([
      fetch(url, { method: 'GET', headers, redirect: 'error', signal: controller.signal }), deadline
    ]);
    if (allowNotFound && response.status === 404) return { value: null, notFound: true };
    if (response.status !== 200) fail(`HTTP ${response.status}`);
    if (/\brel\s*=\s*(?:"[^"]*\bnext\b[^"]*"|'[^']*\bnext\b[^']*'|next\b)/i.test(response.headers.get('link') ?? '')) {
      fail('pagination HTTP Link indicates more pages');
    }
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json' && !/^application\/[a-z0-9.+-]+\+json$/.test(contentType)) fail('expected JSON content type');
    const length = response.headers.get('content-length');
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > REMOTE_FLIGHT_FEED_MAX_BYTES)) fail('response byte limit exceeded');
    if (!response.body) fail('missing JSON body');
    reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0;
    let body = '';
    while (true) {
      const chunk = await Promise.race([reader.read(), deadline]);
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > REMOTE_FLIGHT_FEED_MAX_BYTES) fail('response byte limit exceeded');
      body += decoder.decode(chunk.value, { stream: true });
    }
    body += decoder.decode();
    return { value: JSON.parse(body), notFound: false };
  } catch (error) {
    if (error instanceof FeedError) throw error;
    if (controller.signal.aborted) fail('request timeout');
    // Do not expose a URL, token, upstream body, or native error cause.
    return fail('request failed or invalid JSON body');
  } finally {
    clearTimeout(timer);
    controller.abort();
    // Cleanup must not extend the deadline while waiting for an uncooperative peer.
    if (reader) void reader.cancel().catch(() => {});
    else if (response?.body) void response.body.cancel().catch(() => {});
  }
}

/** One complete list, no DB imports, retries, pagination following, or fallback. */
export async function readRemoteFlights(params: RemoteFlightQuery): Promise<RemoteFlightRecord[]> {
  const query = queryParameters(params);
  const { url, headers } = configuredEndpoint();
  for (const key of ['date', 'arrDep', 'search']) url.searchParams.delete(key);
  url.searchParams.set('date', query.date!);
  if (query.arrDep) url.searchParams.set('arrDep', query.arrDep);
  if (query.search) url.searchParams.set('search', query.search);
  const { value } = await requestJson(url, headers);
  let rows: unknown[];
  if (Array.isArray(value)) rows = value;
  else {
    if (!object(value) || !Array.isArray(value.data)) fail('expected array or {data: array}');
    rows = value.data;
    const { data: _, ...metadata } = value;
    completePagination(metadata, rows.length);
  }
  const ids = new Set<number>();
  return rows.map(row => {
    const record = normalizeRecord(row, query);
    if (ids.has(record.FlightId)) fail('duplicate FlightId');
    ids.add(record.FlightId);
    return record;
  });
}

/** Detail is list-path/:id, retaining static query/auth; only HTTP 404 means absent. */
export async function readRemoteFlight(flightId: number): Promise<RemoteFlightRecord | null> {
  positiveId(flightId, 'FlightId');
  const { url, headers } = configuredEndpoint();
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/${flightId}`;
  for (const key of ['date', 'arrDep', 'search']) url.searchParams.delete(key);
  const { value, notFound } = await requestJson(url, headers, true);
  if (notFound) return null;
  let row = value;
  if (object(value) && Object.prototype.hasOwnProperty.call(value, 'data')) {
    if (Object.keys(value).length !== 1) fail('invalid detail envelope');
    row = value.data;
  }
  const record = normalizeRecord(row);
  if (record.FlightId !== flightId) fail('detail FlightId mismatch');
  return record;
}
