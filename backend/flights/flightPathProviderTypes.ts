import type { FlightRecord } from './flightModels';
import type { FlightPathConfig, FlightPathSource } from '../config/flightPathConfig';

export type FlightPathFlight = Pick<FlightRecord, 'FlightNo' | 'FlightDate' | 'ArrDep' | 'Route' | 'ScheduledTime' | 'ActualTime'>;
export interface FlightPathCoordinate {
  latitude: number;
  longitude: number;
  /** UTC ISO 8601. Provider Unix seconds are converted; milliseconds are rejected. */
  timestamp?: string;
  altitudeMeters?: number;
}
export interface FlightPathSegment {
  coordinates: FlightPathCoordinate[];
  estimated?: boolean;
  name?: string;
  airwayId?: string;
  /** Catalog segment context; retained on fragments when invalid points split it. */
  waypointIds?: readonly string[];
  provenance?: Record<string, unknown>;
}
export interface FlightPathResult {
  source: FlightPathSource;
  status: 'available' | 'partial' | 'unavailable';
  geometryKind: 'published-reference' | 'observed-track';
  segments: FlightPathSegment[];
  reason?: string;
  provenance: Record<string, unknown>;
  durationSeconds?: number;
}
/** Catalog owns publication validity and route selection; provider owns no catalog/SQL. */
export type PublishedFlightPath = Omit<FlightPathResult, 'source' | 'geometryKind'>;
export type PublishedFlightPathProvider = (flight: FlightPathFlight) => PublishedFlightPath | null | Promise<PublishedFlightPath | null>;
export type FlightPathFetch = (url: string, init: RequestInit) => Promise<Response>;
export interface FlightPathDependencies {
  publishedProvider?: PublishedFlightPathProvider;
  fetchImpl?: FlightPathFetch;
  /** Full explicit override for tests/composition; defaults to the central config. */
  config?: FlightPathConfig;
}

export function validCoordinate(value: unknown): value is FlightPathCoordinate {
  const p = value as FlightPathCoordinate;
  return !!p && typeof p.latitude === 'number' && Number.isFinite(p.latitude) && Math.abs(p.latitude) <= 90 &&
    typeof p.longitude === 'number' && Number.isFinite(p.longitude) && Math.abs(p.longitude) <= 180;
}
