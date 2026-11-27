import type { FlightPathConfig } from '../config/flightPathConfig';
import type { FlightPathFlight } from './flightPathProviderTypes';

export interface FlightMatchWindow {
  origin: string;
  destination: string;
  flightNo: string;
  eventFrom: number;
  eventTo: number;
  dayStart: number;
  dayEnd: number;
  queryFrom: number;
  queryTo: number;
}
export interface FlightSummary {
  fr24_id: string;
  flight?: unknown;
  orig_iata?: unknown;
  orig_icao?: unknown;
  dest_iata?: unknown;
  dest_icao?: unknown;
  dest_iata_actual?: unknown;
  dest_icao_actual?: unknown;
  datetime_takeoff?: unknown;
  datetime_landed?: unknown;
  first_seen?: unknown;
  last_seen?: unknown;
  flight_ended?: unknown;
}

const code = (value: unknown): string => typeof value === 'string' ? value.trim().toUpperCase() : '';
const flightNumber = (value: unknown): string => code(value).replace(/\s/g, '');
function validDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const ms = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

/** FR24 schema uses ISO UTC; legacy numeric Unix SECONDS are accepted explicitly. */
export function normalizeProviderTimestamp(value: unknown, defaultOffsetMinutes = 0): number | null {
  if (typeof value === 'number') {
    // Contemporary aviation dates only; a millisecond epoch must never become seconds.
    return Number.isFinite(value) && value >= 946684800 && value < 4102444800 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})?$/.exec(value.trim());
  if (!m || !validDay(m[1]) || +m[2] > 23 || +m[3] > 59 || +m[4] > 59) return null;
  let offsetMinutes = defaultOffsetMinutes;
  if (m[6] === 'Z') offsetMinutes = 0;
  else if (m[6]) {
    const hour = +m[6].slice(1, 3);
    const minute = +m[6].slice(4, 6);
    if (hour > 14 || minute > 59 || (hour === 14 && minute !== 0)) return null;
    offsetMinutes = (hour * 60 + minute) * (m[6][0] === '-' ? -1 : 1);
  }
  const ms = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}${m[5] || ''}Z`) - offsetMinutes * 60000;
  const seconds = ms / 1000;
  return Number.isFinite(seconds) && seconds >= 946684800 && seconds < 4102444800 ? seconds : null;
}

export function buildFlightMatchWindow(flight: FlightPathFlight, config: FlightPathConfig): FlightMatchWindow | null {
  if (!flight || !['A', 'D'].includes(flight.ArrDep) || typeof flight.FlightDate !== 'string' || !validDay(flight.FlightDate)) return null;
  const route = typeof flight.Route === 'string' ? /^([A-Z]{3,4})\s*-\s*([A-Z]{3,4})$/.exec(flight.Route.trim().toUpperCase()) : null;
  const flightNo = flightNumber(flight.FlightNo);
  if (!route || route[1] === route[2] || !/^[A-Z0-9]{2,3}\d{1,4}[A-Z]?$/.test(flightNo)) return null;
  const dayStart = Date.parse(`${flight.FlightDate}T00:00:00Z`) / 1000 - config.localUtcOffsetMinutes * 60;
  const dayEnd = dayStart + 86400;
  const hasTime = (v: unknown) => v !== undefined && v !== null && v !== '';
  const actual = hasTime(flight.ActualTime);
  const time = actual ? flight.ActualTime : flight.ScheduledTime;
  let eventFrom = dayStart;
  let eventTo = dayEnd - 1;
  if (hasTime(time)) {
    if (typeof time !== 'string') return null;
    const clock = /^(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(time.trim());
    let anchor: number | null;
    if (clock) {
      if (+clock[1] > 23 || +clock[2] > 59 || +(clock[3] || 0) > 59) return null;
      anchor = dayStart + +clock[1] * 3600 + +clock[2] * 60 + +(clock[3] || 0);
    } else anchor = normalizeProviderTimestamp(time, config.localUtcOffsetMinutes);
    // FlightDate is explicitly the local event day. Never infer a different day.
    if (anchor === null || anchor < dayStart || anchor >= dayEnd) return null;
    const tolerance = actual ? config.fr24.actualTimeWindowSeconds : config.fr24.scheduledTimeWindowSeconds;
    eventFrom = Math.max(dayStart, anchor - tolerance);
    eventTo = Math.min(dayEnd - 1, anchor + tolerance);
  }
  return { origin: route[1], destination: route[2], flightNo, eventFrom, eventTo, dayStart, dayEnd,
    queryFrom: eventFrom - config.fr24.firstSeenLookbackSeconds, queryTo: eventTo };
}

export function matchFlightSummary(rows: unknown[], window: FlightMatchWindow, flight: FlightPathFlight, config: FlightPathConfig): FlightSummary | string {
  const matches = new Map<string, FlightSummary>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const s = row as FlightSummary;
    if (typeof s.fr24_id !== 'string' || !/^[a-f0-9]{1,16}$/i.test(s.fr24_id) || flightNumber(s.flight) !== window.flightNo) continue;
    if (code(window.origin.length === 3 ? s.orig_iata : s.orig_icao) !== window.origin ||
        code(window.destination.length === 3 ? s.dest_iata : s.dest_icao) !== window.destination) continue;
    // Reject diversions even if an intended IATA code still matches the requested route.
    if ((code(s.dest_iata_actual) && code(s.dest_iata_actual) !== code(s.dest_iata)) ||
        (code(s.dest_icao_actual) && code(s.dest_icao_actual) !== code(s.dest_icao))) continue;
    const takeoff = normalizeProviderTimestamp(s.datetime_takeoff);
    const landed = normalizeProviderTimestamp(s.datetime_landed);
    const event = flight.ArrDep === 'A' ? landed : takeoff;
    if (event === null || event < window.eventFrom || event > window.eventTo || event < window.dayStart || event >= window.dayEnd) continue;
    if (takeoff !== null && landed !== null && (landed <= takeoff || landed - takeoff > config.fr24.maxFlightDurationSeconds)) continue;
    matches.set(s.fr24_id.toLowerCase(), s);
  }
  if (!matches.size) return 'no_matching_flight';
  if (matches.size !== 1) return 'ambiguous_flight_match';
  return matches.values().next().value;
}
