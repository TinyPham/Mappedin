import catalogSnapshot from '../data/aviation/publishedAirRoutes.json';

export type PublishedCoordinate = { latitude: number; longitude: number };
export type PublishedFlightInput = {
  Route?: string | null;
  ArrDep?: string | null;
  FlightDate?: string | Date | null;
  OriginAirport?: { iataCode?: string | null } | null;
  DestinationAirport?: { iataCode?: string | null } | null;
};

type Source = {
  url: string; title: string; status: string; checkedOn: string; sha256: string;
  effectiveFrom?: string | null; effectiveUntil?: string | null;
};
type Waypoint = { latitudeDms: string; longitudeDms: string; sourceIds: string[]; locator: string };
type AirwayLeg = {
  from: string; to: string; directions: string[]; sourceIds: string[]; locator: string;
  cruisingLevelDirections?: string[];
};
type ChainLink = { airwayId: string; from: string; to: string; direction: string };
type Scenario = {
  originCode: string; destinationCode: string; direction: string; selection: string;
  chain: ChainLink[]; missingCoverage: string[]; selectionReason: string; supportingSourceIds: string[];
};
export type PublishedAirRouteCatalog = {
  schemaVersion: number; checkedOn: string; timeZone: string; reviewBefore: string; referenceOnly: boolean;
  limitations: string[]; sources: Record<string, Source>; waypoints: Record<string, Waypoint>;
  airways: Record<string, { pointIds: string[]; legs: AirwayLeg[] }>;
  scenarios: Record<string, Scenario>; unavailableOrigins: Record<string, string>;
};

export type PublishedCoverage = {
  complete: false;
  missingOrigin: true;
  missingEnrouteBefore: true;
  missingEnrouteAfter: true;
  missingArrival: true;
  missingStar: true;
  missingApproach: true;
  missingLanding: true;
  firstKnownFix?: string;
  lastKnownFix?: string;
  missingSections: string[];
};

export type PublishedFlightPath = {
  source: 'published-network';
  status: 'available' | 'partial' | 'unavailable';
  geometryKind: 'published-reference';
  segments: Array<{
    kind: 'airway'; name: string; airwayId: string; direction: 'forward' | 'reverse';
    waypointIds: string[]; coordinates: PublishedCoordinate[]; estimated: true;
    provenance: { sourceIds: string[]; sources: string[]; locators: string[]; referenceOnly: true };
  }>;
  reason: string;
  provenance: {
    sources: string[]; referenceOnly: true; scenarioAssumed: boolean;
    checkedOn: string; timeZone: string; reviewBefore: string; effectiveFrom?: string;
    scenarioId?: string; selectionReason?: string; limitations: string[];
    coverage: PublishedCoverage;
    excludedSources: Array<{ url: string; evidenceUrl: string; checkedOn: string; reason: string }>;
    airportReference: {
      airportCode: 'LTH'; icaoCode: 'VVLT'; latitude: number; longitude: number;
      source: string; locator: string; referenceOnly: true; usage: 'gap-boundary-only';
    };
  };
  // Deliberately omitted: no duration can be inferred from published waypoint geometry.
  durationSeconds?: number;
};

/** Exact compact AIP DMS -> decimal degrees; never interpolate or round the source. */
export function parsePublishedCoordinate(value: unknown, axis: 'latitude' | 'longitude'): number | null {
  if (typeof value !== 'string') return null;
  const match = (axis === 'latitude' ? /^(\d{2})(\d{2})(\d{2}(?:\.\d+)?)([NS])$/
    : /^(\d{3})(\d{2})(\d{2}(?:\.\d+)?)([EW])$/).exec(value);
  if (!match) return null;
  const degrees = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const limit = axis === 'latitude' ? 90 : 180;
  if (minutes >= 60 || seconds >= 60 || degrees > limit || (degrees === limit && (minutes || seconds))) return null;
  return (degrees + minutes / 60 + seconds / 3600) * (/[SW]/.test(match[4]) ? -1 : 1);
}

function civilDate(value: unknown): string | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)?$/.test(value)) return null;
  const date = value.slice(0, 10);
  const parsed = new Date(date + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

function unique<T>(values: T[]): T[] { return [...new Set(values)]; }
function own<T>(record: Record<string, T>, key: string): T | undefined {
  return record && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function sourceProblem(catalog: PublishedAirRouteCatalog, sourceIds: string[], date: string): string | null {
  if (!Array.isArray(sourceIds) || sourceIds.length === 0) return 'Missing primary-source chain.';
  for (const id of sourceIds) {
    const source = own(catalog.sources, id);
    if (!source || source.status !== 'current' || !source.url.startsWith('https://aim.vatm.vn/')) {
      return `Primary source ${id} is missing, invalid or not verified current.`;
    }
    const from = civilDate(source.effectiveFrom);
    const until = source.effectiveUntil == null ? null : civilDate(source.effectiveUntil);
    if (!from || date < from || (source.effectiveUntil != null && (!until || date >= until))) {
      return `Primary source ${id} is outside its verified effective validity window.`;
    }
  }
  return null;
}

function initialResult(catalog: PublishedAirRouteCatalog): PublishedFlightPath {
  const evidenceIds = ['vn-history', 'vn-cover', 'vn-sup-index', 'vn-aic14'];
  const sourceUrls = evidenceIds.map(id => own(catalog.sources, id)?.url).filter((url): url is string => !!url);
  return {
    source: 'published-network', status: 'unavailable', geometryKind: 'published-reference', segments: [],
    reason: 'No verified published reference scenario matches this flight.',
    provenance: {
      sources: unique(sourceUrls), referenceOnly: true, scenarioAssumed: false,
      checkedOn: catalog.checkedOn, timeZone: catalog.timeZone, reviewBefore: catalog.reviewBefore,
      limitations: [...catalog.limitations],
      coverage: {
        complete: false, missingOrigin: true, missingEnrouteBefore: true, missingEnrouteAfter: true,
        missingArrival: true, missingStar: true, missingApproach: true, missingLanding: true,
        missingSections: ['origin-departure', 'enroute-before-first-fix', 'enroute-after-last-fix', 'arrival-star', 'final-approach', 'landing']
      },
      excludedSources: [{
        url: own(catalog.sources, 'vn-sup29')?.url ?? '',
        evidenceUrl: own(catalog.sources, 'vn-sup-index')?.url ?? '', checkedOn: catalog.checkedOn,
        reason: 'SUP 29/25 is listed under Recently invalid SUPs in the live official AIP SUP index checked 2026-11-04. Exact cancellation instant and replacement procedure geometry were not established.'
      }],
      // AIC A14/26 section 2.1. This point is metadata, never an airway vertex.
      airportReference: {
        airportCode: 'LTH', icaoCode: 'VVLT',
        latitude: parsePublishedCoordinate('104704.09N', 'latitude')!,
        longitude: parsePublishedCoordinate('1070227.50E', 'longitude')!,
        source: own(catalog.sources, 'vn-aic14')?.url ?? '', locator: 'AIC A14/26 section 2.1, ARP (WGS-84)',
        referenceOnly: true, usage: 'gap-boundary-only'
      }
    }
  };
}

/**
 * Pure, synchronous provider: no network, database, clock, proximity matching,
 * path search, smoothing or great-circle fallback. FlightDate is mandatory.
 * The optional catalog argument enables offline source/continuity validation.
 * Every configured route is currently partial; no arrival clearance is claimed.
 */
export function getPublishedFlightPath(
  flight: PublishedFlightInput | null | undefined,
  catalog: PublishedAirRouteCatalog = catalogSnapshot
): PublishedFlightPath {
  const result = initialResult(catalog);
  const unavailable = (reason: string): PublishedFlightPath => ({ ...result, status: 'unavailable', segments: [], reason });
  if (catalog.schemaVersion !== 1 || catalog.referenceOnly !== true) return unavailable('Unsupported or non-reference catalog.');
  if (!flight || flight.ArrDep !== 'A') return unavailable('Only explicitly configured arrival direction reference scenarios are supported; routes are never reversed.');
  const route = typeof flight.Route === 'string' ? /^([A-Z]{3})\s*-\s*([A-Z]{3})$/.exec(flight.Route.trim().toUpperCase()) : null;
  if (!route || route[2] !== 'LTH' || route[1] === route[2]) return unavailable('Missing, malformed or conflicting ordered origin-destination route.');
  const [, origin, destination] = route;
  for (const [airport, code] of [[flight.OriginAirport, origin], [flight.DestinationAirport, destination]] as const) {
    if (airport?.iataCode && airport.iataCode.trim().toUpperCase() !== code) return unavailable('Airport metadata conflicts with the ordered flight route.');
  }
  const date = civilDate(flight.FlightDate);
  if (!date) return unavailable('A valid FlightDate is required to check the source effective and review window.');
  if (!civilDate(catalog.reviewBefore) || date >= catalog.reviewBefore) return unavailable('Catalog review window has expired for this FlightDate; refresh official AIP/SUP/NOTAM evidence before drawing.');
  const scenarioId = `${origin}-${destination}`;
  const scenario = own(catalog.scenarios, scenarioId);
  if (!scenario) return unavailable(own(catalog.unavailableOrigins, origin) ?? 'No primary-source reference chain is configured for this origin; no route is inferred.');
  if (scenario.originCode !== origin || scenario.destinationCode !== destination || scenario.direction !== 'arrival'
    || scenario.selection !== 'assumed-reference-scenario' || !Array.isArray(scenario.chain) || !scenario.chain.length
    || !Array.isArray(scenario.missingCoverage) || !scenario.missingCoverage.length) {
    return unavailable('Reference scenario direction, coverage or selection evidence is missing or inconsistent.');
  }

  const segments: PublishedFlightPath['segments'] = [];
  const allSourceIds: string[] = [];
  for (const link of scenario.chain) {
    const airway = own(catalog.airways, link.airwayId);
    if (!airway || !Array.isArray(airway.pointIds) || !Array.isArray(airway.legs)
      || airway.legs.length !== airway.pointIds.length - 1 || new Set(airway.pointIds).size !== airway.pointIds.length) {
      return unavailable(`Published airway ${link.airwayId} has missing or inconsistent geometry/legs.`);
    }
    // Each table adjacency must be represented. A missing intermediate point
    // must never be filtered out and replaced by a new direct segment.
    if (airway.legs.some((leg, i) => leg.from !== airway.pointIds[i] || leg.to !== airway.pointIds[i + 1])) {
      return unavailable(`Published airway ${link.airwayId} has a geometry gap or non-published adjacency.`);
    }
    const fromIndex = airway.pointIds.indexOf(link.from);
    const toIndex = airway.pointIds.indexOf(link.to);
    const step = link.direction === 'forward' ? 1 : link.direction === 'reverse' ? -1 : 0;
    if (fromIndex < 0 || toIndex < 0 || step === 0 || (toIndex - fromIndex) * step <= 0) {
      return unavailable(`Published airway ${link.airwayId} does not support this explicit reference direction.`);
    }
    if (segments.length && segments[segments.length - 1].waypointIds.at(-1) !== link.from) {
      return unavailable('Disconnected published source chain; no geometry is drawn across the missing connection.');
    }
    const waypointIds: string[] = [];
    const coordinates: PublishedCoordinate[] = [];
    const sourceIds: string[] = [];
    const locators: string[] = [];
    for (let i = fromIndex; ; i += step) {
      const id = airway.pointIds[i];
      const point = own(catalog.waypoints, id);
      if (!point) return unavailable(`Published waypoint ${id} is missing; geometry cannot bridge the gap.`);
      const latitude = parsePublishedCoordinate(point.latitudeDms, 'latitude');
      const longitude = parsePublishedCoordinate(point.longitudeDms, 'longitude');
      if (latitude == null || longitude == null) return unavailable(`Published waypoint ${id} has missing or invalid coordinates.`);
      const pointProblem = sourceProblem(catalog, point.sourceIds, date);
      if (pointProblem) return unavailable(pointProblem);
      waypointIds.push(id); coordinates.push({ latitude, longitude }); sourceIds.push(...point.sourceIds);
      locators.push(point.locator);
      if (i === toIndex) break;
      const leg = airway.legs[step === 1 ? i : i - 1];
      if (!Array.isArray(leg.directions) || !leg.directions.includes(link.direction)) return unavailable(`Published airway ${link.airwayId} leg direction is not permitted.`);
      const legProblem = sourceProblem(catalog, leg.sourceIds, date);
      if (legProblem) return unavailable(legProblem);
      sourceIds.push(...leg.sourceIds); locators.push(leg.locator);
    }
    const ids = unique(sourceIds);
    allSourceIds.push(...ids);
    segments.push({
      kind: 'airway', name: `${link.airwayId} ${link.from} → ${link.to} (published reference)`, airwayId: link.airwayId,
      direction: link.direction as 'forward' | 'reverse', waypointIds, coordinates,
      estimated: true, // The selected scenario and flown turn geometry are not verified.
      provenance: { sourceIds: ids, sources: ids.map(id => catalog.sources[id].url), locators: unique(locators), referenceOnly: true }
    });
  }

  const firstFix = segments[0].waypointIds[0];
  const lastFix = segments[segments.length - 1].waypointIds.at(-1)!;
  result.status = 'partial';
  result.segments = segments;
  result.reason = `Partial published reference: origin departure and enroute connection to ${firstFix} are missing. Final enroute connection from ${lastFix} to Long Thanh, arrival STAR, final approach and landing are missing. This explicit scenario is assumed, not a verified flight plan; retired SUP 29/25 procedures are excluded.`;
  result.provenance.scenarioAssumed = true;
  result.provenance.scenarioId = scenarioId;
  result.provenance.selectionReason = scenario.selectionReason;
  result.provenance.coverage.firstKnownFix = firstFix;
  result.provenance.coverage.lastKnownFix = lastFix;
  result.provenance.effectiveFrom = unique(allSourceIds).map(id => catalog.sources[id].effectiveFrom!).sort().at(-1);
  result.provenance.sources = unique([...result.provenance.sources, ...allSourceIds.map(id => catalog.sources[id].url),
    ...scenario.supportingSourceIds.map(id => own(catalog.sources, id)?.url).filter((url): url is string => !!url)]);
  return result;
}
