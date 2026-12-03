import type { FlightPathConfig } from '../config/flightPathConfig';
import { validateFlightPathConfig } from '../config/flightPathConfig';
import { buildFlightMatchWindow, matchFlightSummary, normalizeProviderTimestamp } from './flightradar24Matching';
import { normalizeFlightTrack } from './flightradar24Track';
import type { FlightPathFetch, FlightPathFlight, FlightPathResult } from './flightPathProviderTypes';

class ProviderError extends Error {}

/** Bounded streaming JSON read, including fetch AND body deadline, with no retries. */
async function requestJson(url: URL, token: string, config: FlightPathConfig, fetchImpl: FlightPathFetch): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  let response: Response | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    return await Promise.race([
      (async () => {
        response = await fetchImpl(url.toString(), { method: 'GET', headers: {
          Authorization: `Bearer ${token}`, Accept: 'application/json', 'Accept-Version': config.fr24.apiVersion,
        }, signal: controller.signal, redirect: 'error' });
        if (!response.ok) throw new ProviderError(`fr24_http_${response.status}`);
        const size = response.headers.get('content-length');
        if (size !== null && (!/^\d+$/.test(size) || Number(size) > config.fr24.maxResponseBytes)) throw new ProviderError('fr24_response_limit_exceeded');
        if (!response.body) throw new ProviderError('fr24_invalid_response');
        reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > config.fr24.maxResponseBytes) throw new ProviderError('fr24_response_limit_exceeded');
          chunks.push(part.value);
        }
        try { return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks))); }
        catch { throw new ProviderError('fr24_invalid_json'); }
      })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new ProviderError('fr24_timeout')); controller.abort(); }, config.fr24.timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    // Cancel without awaiting an uncooperative stream supplied by a caller.
    if (reader) void reader.cancel().catch(() => {});
    else if (response?.body) void response.body.cancel().catch(() => {});
  }
}

export async function getFlightradar24FlightPath(flight: FlightPathFlight, config: FlightPathConfig, fetchImpl: FlightPathFetch): Promise<FlightPathResult> {
  const provenance: Record<string, unknown> = { provider: 'Flightradar24 API' };
  const unavailable = (reason: string): FlightPathResult => ({ source: 'flightradar24', status: 'unavailable', geometryKind: 'observed-track', segments: [], reason, provenance });
  const invalid = validateFlightPathConfig(config);
  if (invalid) return unavailable(invalid);
  provenance.apiVersion = config.fr24.apiVersion;
  const token = process.env[config.tokenEnv]?.trim();
  if (!token || /^(?:your[\s_-].*|<.*>|changeme|replace[\s_-].*|undefined|null)$/i.test(token)) return unavailable(`fr24_token_missing:${config.tokenEnv}`);
  if (/\s|[\x00-\x1f\x7f]/.test(token)) return unavailable(`fr24_token_invalid:${config.tokenEnv}`);
  if (typeof fetchImpl !== 'function') return unavailable('fr24_fetch_unavailable');
  const window = buildFlightMatchWindow(flight, config);
  if (!window) return unavailable('invalid_flight_identity_or_time');
  Object.assign(provenance, { route: `${window.origin}-${window.destination}`, flightNo: window.flightNo, flightDate: flight.FlightDate,
    direction: flight.ArrDep, matchedEvent: flight.ArrDep === 'A' ? 'landing' : 'takeoff', timezone: config.localTimezone,
    queryFrom: new Date(window.queryFrom * 1000).toISOString(), queryTo: new Date(window.queryTo * 1000).toISOString() });
  try {
    const url = new URL(config.fr24.summaryPath, config.fr24.baseUrl);
    url.searchParams.set('flights', window.flightNo);
    url.searchParams.set('routes', `${window.origin}-${window.destination}`);
    url.searchParams.set('flight_datetime_from', new Date(window.queryFrom * 1000).toISOString());
    url.searchParams.set('flight_datetime_to', new Date(window.queryTo * 1000).toISOString());
    url.searchParams.set('limit', String(config.fr24.maxSummaryResults));
    url.searchParams.set('sort', 'asc');
    const response = await requestJson(url, token, config, fetchImpl) as { data?: unknown[] };
    if (!response || !Array.isArray(response.data)) return unavailable('fr24_invalid_summary_response');
    if (response.data.length >= config.fr24.maxSummaryResults) return unavailable('summary_result_limit_reached');
    const matched = matchFlightSummary(response.data, window, flight, config);
    if (typeof matched === 'string') return unavailable(matched);
    Object.assign(provenance, { fr24Id: matched.fr24_id, summaryEndpoint: config.fr24.summaryPath, tracksEndpoint: config.fr24.tracksPath,
      receivedAt: new Date().toISOString(), maxRetentionSeconds: config.fr24.maxRetentionSeconds });
    const trackUrl = new URL(config.fr24.tracksPath, config.fr24.baseUrl);
    trackUrl.searchParams.set('flight_id', matched.fr24_id);
    const trackResponse = await requestJson(trackUrl, token, config, fetchImpl);
    const normalized = normalizeFlightTrack(trackResponse, matched, config);
    if (normalized.status === 'unavailable') return unavailable(normalized.reason);
    const takeoff = normalizeProviderTimestamp(matched.datetime_takeoff);
    const landed = normalizeProviderTimestamp(matched.datetime_landed);
    const duration = takeoff !== null && landed !== null ? landed - takeoff : null;
    return { source: 'flightradar24', geometryKind: 'observed-track', ...normalized, provenance,
      ...(duration !== null && duration > 0 && duration <= config.fr24.maxFlightDurationSeconds ? { durationSeconds: duration } : {}) };
  } catch (error) {
    return unavailable(error instanceof ProviderError ? error.message : 'fr24_request_failed');
  }
}
