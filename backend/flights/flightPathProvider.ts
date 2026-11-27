import { flightPathConfig, validateFlightPathConfig } from '../config/flightPathConfig';
import { getFlightradar24FlightPath } from './flightradar24';
import { normalizeProviderTimestamp } from './flightradar24Matching';
import { validCoordinate } from './flightPathProviderTypes';
import type { FlightPathDependencies, FlightPathFlight, FlightPathResult, FlightPathSegment } from './flightPathProviderTypes';

export type { FlightPathFlight, FlightPathResult, FlightPathCoordinate, FlightPathSegment, PublishedFlightPath,
  PublishedFlightPathProvider, FlightPathDependencies, FlightPathFetch } from './flightPathProviderTypes';

/** Explicit modes stay isolated. Auto selects one source and never blends or invents geometry. */
export async function getFlightPath(flight: FlightPathFlight, dependencies: FlightPathDependencies = {}): Promise<FlightPathResult> {
  const config = dependencies?.config ?? flightPathConfig;
  const source = config?.mode === 'flightradar24' ? 'flightradar24' : 'published-network';
  const unavailable = (reason: string): FlightPathResult => ({ source, status: 'unavailable',
    geometryKind: source === 'flightradar24' ? 'observed-track' : 'published-reference', segments: [], reason, provenance: {} });
  const invalid = validateFlightPathConfig(config);
  if (invalid) return unavailable(invalid);
  if (config.mode === 'auto') {
    const observed = await getFlightradar24FlightPath(flight, config, dependencies.fetchImpl ?? globalThis.fetch);
    const attempts = [{ source: observed.source, status: observed.status, ...(observed.reason ? { reason: observed.reason } : {}) }];
    const selected = (path: FlightPathResult): FlightPathResult => ({ ...path, provenance: { ...path.provenance,
      providerSelection: { strategy: 'prefer-observed', attempts } } });
    // Keep partial observed tracks intact, including their gaps. A reference is
    // never appended to an observation to pretend the same flight was tracked.
    if (observed.status !== 'unavailable') return selected(observed);
    const reference = await getFlightPath(flight, { ...dependencies, config: { ...config, mode: 'published-network' } });
    attempts.push({ source: reference.source, status: reference.status, ...(reference.reason ? { reason: reference.reason } : {}) });
    return selected(reference.status !== 'unavailable' ? reference : observed);
  }
  if (source === 'flightradar24') return getFlightradar24FlightPath(flight, config, dependencies.fetchImpl ?? globalThis.fetch);
  if (typeof dependencies?.publishedProvider !== 'function') return unavailable('published_provider_not_configured');
  let timer: ReturnType<typeof setTimeout>;
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => dependencies.publishedProvider(flight)),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), config.publishedTimeoutMs); }),
    ]);
    if (!value) return unavailable('published_reference_unavailable');
    if (!['available', 'partial', 'unavailable'].includes(value.status) || !Array.isArray(value.segments) ||
        !value.provenance || typeof value.provenance !== 'object') return unavailable('invalid_published_reference');
    if (value.status === 'unavailable') return { ...unavailable(value.reason || 'published_reference_unavailable'), provenance: value.provenance };
    if (value.segments.length > config.maxSegments) return unavailable('published_reference_limit_exceeded');
    let points = 0;
    let discarded = false;
    const segments: FlightPathSegment[] = [];
    for (const segment of value.segments) {
      if (!segment || !Array.isArray(segment.coordinates)) return unavailable('invalid_published_reference');
      let current: FlightPathSegment | undefined;
      for (const p of segment.coordinates) {
        if (++points > config.maxPublishedPoints) return unavailable('published_reference_limit_exceeded');
        if (!validCoordinate(p)) { current = undefined; discarded = true; continue; }
        const timestamp = p.timestamp === undefined ? undefined : normalizeProviderTimestamp(p.timestamp);
        if (timestamp === null) { current = undefined; discarded = true; continue; }
        if (!current) {
          current = { coordinates: [], ...(typeof segment.estimated === 'boolean' ? { estimated: segment.estimated } : {}),
            ...(typeof segment.name === 'string' ? { name: segment.name } : {}),
            ...(typeof segment.airwayId === 'string' ? { airwayId: segment.airwayId } : {}),
            ...(Array.isArray(segment.waypointIds) && segment.waypointIds.every(id => typeof id === 'string') ? { waypointIds: [...segment.waypointIds] } : {}),
            ...(segment.provenance && typeof segment.provenance === 'object' && !Array.isArray(segment.provenance) ? { provenance: { ...segment.provenance } } : {}) };
          segments.push(current);
          if (segments.length > config.maxSegments) return unavailable('published_reference_limit_exceeded');
        }
        current.coordinates.push({ latitude: p.latitude, longitude: p.longitude,
          ...(timestamp !== undefined ? { timestamp: new Date(timestamp * 1000).toISOString() } : {}),
          ...(typeof p.altitudeMeters === 'number' && Number.isFinite(p.altitudeMeters) ? { altitudeMeters: p.altitudeMeters } : {}) });
      }
    }
    if (!segments.length) return unavailable('published_reference_unavailable');
    const partial = discarded || segments.length > 1 || segments.some(s => s.coordinates.length < 2) || value.status === 'partial';
    return { source, geometryKind: 'published-reference', status: partial ? 'partial' : 'available', segments,
      ...(value.reason ? { reason: value.reason } : partial ? { reason: 'published_reference_has_gaps' } : {}),
      provenance: value.provenance,
      ...(typeof value.durationSeconds === 'number' && Number.isFinite(value.durationSeconds) && value.durationSeconds > 0 ? { durationSeconds: value.durationSeconds } : {}) };
  } catch (error) {
    return unavailable(error instanceof Error && error.message === 'timeout' ? 'published_provider_timeout' : 'published_provider_failed');
  } finally {
    clearTimeout(timer);
  }
}
