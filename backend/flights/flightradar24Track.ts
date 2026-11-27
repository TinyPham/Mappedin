import type { FlightPathConfig } from '../config/flightPathConfig';
import { normalizeProviderTimestamp } from './flightradar24Matching';
import type { FlightSummary } from './flightradar24Matching';
import { validCoordinate } from './flightPathProviderTypes';
import type { FlightPathCoordinate, FlightPathSegment } from './flightPathProviderTypes';

interface NormalizedTrack {
  status: 'available' | 'partial' | 'unavailable';
  segments: FlightPathSegment[];
  reason?: string;
}

/** Distance is only a plausibility check; it never generates route coordinates. */
function distanceMeters(a: FlightPathCoordinate, b: FlightPathCoordinate): number {
  const rad = Math.PI / 180;
  const lat = (b.latitude - a.latitude) * rad;
  const lon = (b.longitude - a.longitude) * rad;
  const h = Math.sin(lat / 2) ** 2 + Math.cos(a.latitude * rad) * Math.cos(b.latitude * rad) * Math.sin(lon / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
}

export function normalizeFlightTrack(value: unknown, summary: FlightSummary, config: FlightPathConfig): NormalizedTrack {
  const unavailable = (reason: string): NormalizedTrack => ({ status: 'unavailable', segments: [], reason });
  // OpenAPI specifies an object; FR24's summary guide also shows a singleton array.
  const tracks = Array.isArray(value) ? (value.length === 1 ? value[0] : null) : value;
  if (!tracks || typeof tracks !== 'object' ||
      typeof tracks.fr24_id !== 'string' || tracks.fr24_id.toLowerCase() !== summary.fr24_id.toLowerCase() ||
      !Array.isArray(tracks.tracks)) return unavailable('fr24_invalid_track_response');
  const points: unknown[] = tracks.tracks;
  if (points.length > config.fr24.maxTrackPoints) return unavailable('fr24_track_point_limit_exceeded');
  const takeoff = normalizeProviderTimestamp(summary.datetime_takeoff);
  const landed = normalizeProviderTimestamp(summary.datetime_landed);
  const firstSeen = normalizeProviderTimestamp(summary.first_seen);
  const lastSeen = normalizeProviderTimestamp(summary.last_seen);
  const anchor = landed ?? takeoff;
  if (anchor === null) return unavailable('fr24_track_event_missing');
  const tolerance = config.fr24.endpointCoverageToleranceSeconds;
  const lower = Math.max(firstSeen ?? takeoff ?? anchor - config.fr24.maxFlightDurationSeconds, anchor - config.fr24.maxFlightDurationSeconds) - tolerance;
  const upper = Math.min(lastSeen ?? landed ?? anchor + config.fr24.maxFlightDurationSeconds, anchor + config.fr24.maxFlightDurationSeconds) + tolerance;
  let current: FlightPathSegment | undefined;
  let previousTime: number | undefined;
  let discarded = false;
  let accepted = 0;
  const segments: FlightPathSegment[] = [];
  for (const raw of points) {
    const p = raw as Record<string, unknown>;
    const timestamp = normalizeProviderTimestamp(p?.timestamp);
    const coordinate = { latitude: p?.lat, longitude: p?.lon };
    const source = typeof p?.source === 'string' ? p.source.trim().toUpperCase() : '';
    if (!validCoordinate(coordinate) || timestamp === null || timestamp < lower || timestamp > upper ||
        p.estimated === true || !config.fr24.observedSources.includes(source)) {
      // Reset at EVERY rejected point, including unknown source/time: never bridge it.
      current = undefined;
      previousTime = undefined;
      discarded = true;
      continue;
    }
    const normalized: FlightPathCoordinate = { ...coordinate, timestamp: new Date(timestamp * 1000).toISOString(),
      ...(typeof p.alt === 'number' && Number.isFinite(p.alt) ? { altitudeMeters: p.alt * 0.3048 } : {}) };
    if (current) {
      const elapsed = timestamp - previousTime;
      if (elapsed <= 0 || elapsed > config.fr24.maxTrackGapSeconds ||
          distanceMeters(current.coordinates[current.coordinates.length - 1], normalized) > elapsed * config.fr24.maxTrackSpeedMetersPerSecond) current = undefined;
    }
    if (!current) {
      current = { coordinates: [] };
      segments.push(current);
      if (segments.length > config.maxSegments) return unavailable('fr24_track_segment_limit_exceeded');
    }
    current.coordinates.push(normalized);
    accepted++;
    previousTime = timestamp;
  }
  if (!accepted) return unavailable('fr24_track_has_no_observed_points');
  const first = normalizeProviderTimestamp(segments[0].coordinates[0].timestamp);
  const finalSegment = segments[segments.length - 1].coordinates;
  const last = normalizeProviderTimestamp(finalSegment[finalSegment.length - 1].timestamp);
  const complete = accepted >= 2 && !discarded && segments.length === 1 && summary.flight_ended === true &&
    takeoff !== null && landed !== null && first <= takeoff && last >= landed;
  return { status: complete ? 'available' : 'partial', segments, ...(complete ? {} : { reason: 'observed_track_incomplete_or_has_gaps' }) };
}
