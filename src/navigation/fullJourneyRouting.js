const EARTH_RADIUS_METERS = 6371000;
const REQUEST_TIMEOUT_MS = 15000;
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

/**
 * @typedef {{latitude: number, longitude: number, floorId?: string,
 *   visualAltitudeMeters?: number, airDisplayFloorId?: string}} JourneyPoint
 * @typedef {{latitude?: number|string, longitude?: number|string, lat?: number|string,
 *   lng?: number|string, lon?: number|string, floorId?: string|null, floor?: {id: string}|null,
 *   visualAltitudeMeters?: number, airDisplayFloorId?: string}} JourneyPointInput
 * @typedef {'departure'|'arrival'} JourneyDirection
 * @typedef {'all'|'road'|'indoor'} JourneyDisplayMode
 * @typedef {'pedestrian'|'motorcycle'|'car'} JourneyTravelMode
 * @typedef {'air'|'road'|'indoor'|'connector'|'gap'} JourneyLegKind
 */

export const WALKING_SPEED_MPS = 1.4;
export const JOURNEY_TRAVEL_MODES = Object.freeze(['pedestrian', 'motorcycle', 'car']);

/** Accept provider mode names only; an unsupported choice must never become a car route. */
export function validateJourneyTravelMode(travelMode) {
  if (!JOURNEY_TRAVEL_MODES.includes(travelMode)) fail('INVALID_TRAVEL_MODE');
  return travelMode;
}

function fail(code) {
  throw Object.assign(new Error(code), {code});
}

function finiteCoordinate(value) {
  if (typeof value === 'string') {
    if (!DECIMAL.test(value.trim())) return null;
    value = Number(value.trim());
  }
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Normalize a single observed point without coercing missing values to zero. */
export function normalizeJourneyCoordinate(point) {
  if (!point || typeof point !== 'object' || Array.isArray(point)) return null;
  const latitude = finiteCoordinate('latitude' in point ? point.latitude : point.lat);
  const longitude = finiteCoordinate('longitude' in point ? point.longitude :
    'lng' in point ? point.lng : point.lon);
  if (latitude === null || longitude === null || Math.abs(latitude) > 90 ||
      Math.abs(longitude) > 180) return null;
  const floorId = point.floorId ?? point.floor?.id;
  return {latitude, longitude, ...(floorId == null || floorId === '' ? {} : {floorId}),
    ...(Number.isFinite(point.visualAltitudeMeters)&&point.visualAltitudeMeters>=0&&point.visualAltitudeMeters<=400000
      ?{visualAltitudeMeters:point.visualAltitudeMeters,...(typeof point.airDisplayFloorId==='string'?{airDisplayFloorId:point.airDisplayFloorId}:{})}:{})};
}

/** A missing point invalidates the whole path; it cannot be silently bridged. */
export function normalizeJourneyCoordinates(coordinates) {
  if (!Array.isArray(coordinates)) fail('INVALID_COORDINATE');
  const result = [];
  for (const value of coordinates) {
    const point = normalizeJourneyCoordinate(value);
    if (!point) fail('INVALID_COORDINATE');
    const previous = result.at(-1);
    if (previous?.latitude === point.latitude && previous.longitude === point.longitude &&
        previous.floorId === point.floorId) continue;
    result.push(point);
  }
  return result;
}

export function journeyDistanceMeters(a, b) {
  const from = normalizeJourneyCoordinate(a);
  const to = normalizeJourneyCoordinate(b);
  if (!from || !to) fail('INVALID_COORDINATE');
  const radians = Math.PI / 180;
  const dLat = (to.latitude - from.latitude) * radians;
  const dLon = (to.longitude - from.longitude) * radians;
  const haversine = Math.sin(dLat / 2) ** 2 + Math.cos(from.latitude * radians) *
    Math.cos(to.latitude * radians) * Math.sin(dLon / 2) ** 2;
  // Clamp rounding at antipodes before taking square roots.
  const bounded = Math.max(0, Math.min(1, haversine));
  return EARTH_RADIUS_METERS * 2 * Math.atan2(Math.sqrt(bounded), Math.sqrt(1 - bounded));
}

function validateDirection(direction) {
  if (direction !== 'departure' && direction !== 'arrival') fail('UNKNOWN_DIRECTION');
}

export function getIndoorHandoff({direction, coordinates} = {}) {
  validateDirection(direction);
  if (coordinates == null || (Array.isArray(coordinates) && coordinates.length === 0)) {
    fail('INDOOR_ROUTE_REQUIRED');
  }
  const path = normalizeJourneyCoordinates(coordinates);
  return direction === 'departure' ? path[0] : path.at(-1);
}

function requireApiKey(apiKey) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) fail('MISSING_ROUTE_API_KEY');
  return apiKey.trim();
}

/** Never retain a transport error that could contain a credential-bearing URL. */
async function requestJson(url, {fetchImpl, signal}) {
  signal?.throwIfAborted();
  const timeoutController = signal ? null : new AbortController();
  const requestSignal = signal ?? timeoutController.signal;
  const timer = timeoutController ? setTimeout(() => timeoutController.abort(), REQUEST_TIMEOUT_MS) : null;
  try {
    const response = await fetchImpl(url.toString(), {method: 'GET', signal: requestSignal});
    requestSignal.throwIfAborted();
    if (!response?.ok) fail('OUTDOOR_ROUTE_REQUEST_FAILED');
    const payload = await response.json();
    requestSignal.throwIfAborted();
    return payload;
  } catch (error) {
    signal?.throwIfAborted();
    if (!timeoutController?.signal.aborted && error?.name === 'AbortError') {
      throw new DOMException('Outdoor route request aborted', 'AbortError');
    }
    fail('OUTDOOR_ROUTE_REQUEST_FAILED');
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function looksLikeCoordinates(text) {
  const unwrapped = text.replace(/^[([{]\s*/, '').replace(/\s*[)\]}]$/, '');
  const tokens = unwrapped.split(',').map(token => token.trim());
  // A house number or postcode alone cannot classify the rest of an address.
  const numericForm = tokens.every(token => token === '' || DECIMAL.test(token) ||
    /^[+-]?0[xob][\da-f]+$/i.test(token) ||
    /^(?:[+-]?(?:Infinity|NaN)|null|undefined|true|false)$/i.test(token));
  const labelledForm = unwrapped.split(/[,;&]/).every(token =>
    /^\s*["']?(?:lat(?:itude)?|lon(?:gitude)?|lng)["']?\s*[:=]\s*["']?[+\-\w.]*["']?\s*$/i.test(token));
  return numericForm || labelledForm || /^[\d\s+.,eE()\[\];/:-]+$/.test(text);
}

function endpointWithLabel(coordinate, label) {
  return {
    latitude: coordinate.latitude,
    longitude: coordinate.longitude,
    label: typeof label === 'string' && label.trim() ? label.trim() :
      `${coordinate.latitude},${coordinate.longitude}`,
  };
}

export async function resolveJourneyOutdoorEndpoint(input, {
  apiKey, fetchImpl = fetch, signal,
} = {}) {
  signal?.throwIfAborted();
  if (typeof input !== 'string') {
    const coordinate = normalizeJourneyCoordinate(input);
    if (!coordinate) fail('INVALID_COORDINATE');
    return endpointWithLabel(coordinate, input.label);
  }
  const text = input.trim();
  if (!text) fail('INVALID_COORDINATE');
  const parts = text.split(',');
  const coordinate = parts.length === 2 ?
    normalizeJourneyCoordinate({latitude: parts[0], longitude: parts[1]}) : null;
  if (coordinate) return endpointWithLabel(coordinate);
  if (looksLikeCoordinates(text)) fail('INVALID_COORDINATE');

  const key = requireApiKey(apiKey);
  const url = new URL(`https://api.tomtom.com/search/2/geocode/${encodeURIComponent(text)}.json`);
  url.searchParams.set('key', key);
  url.searchParams.set('limit', '1');
  const payload = await requestJson(url, {fetchImpl, signal});
  const result = Array.isArray(payload?.results) ? payload.results[0] : null;
  const position = normalizeJourneyCoordinate(result?.position);
  const label = result?.address?.freeformAddress;
  if (!position || typeof label !== 'string' || !label.trim()) fail('OUTDOOR_ROUTE_UNAVAILABLE');
  return endpointWithLabel(position, label);
}

/**
 * Predictive search for addresses, neighborhoods and named POIs in Vietnam.
 * @param {string} query
 * @param {{apiKey?: string, fetchImpl?: typeof fetch, signal?: AbortSignal, limit?: number}} options
 */
export async function searchJourneyOutdoorPlaces(query, {
  apiKey, fetchImpl = fetch, signal, limit = 5,
} = {}) {
  signal?.throwIfAborted();
  const text = typeof query === 'string' ? query.trim() : '';
  if (text.length < 2 || looksLikeCoordinates(text)) return [];
  const key = requireApiKey(apiKey);
  const url = new URL(`https://api.tomtom.com/search/2/search/${encodeURIComponent(text)}.json`);
  url.searchParams.set('key', key);
  url.searchParams.set('typeahead', 'true');
  url.searchParams.set('countrySet', 'VN');
  url.searchParams.set('limit', String(Math.max(1, Math.min(10, Math.floor(limit) || 5))));
  const payload = await requestJson(url, {fetchImpl, signal});
  const results = [], seen = new Set();
  for (const item of Array.isArray(payload?.results) ? payload.results : []) {
    const point = normalizeJourneyCoordinate(item?.position);
    const address = typeof item?.address?.freeformAddress === 'string' ? item.address.freeformAddress.trim() : '';
    const name = typeof item?.poi?.name === 'string' && item.poi.name.trim() ?
      item.poi.name.trim() : address;
    if (!point || !name) continue;
    const label = address && address !== name ? `${name}, ${address}` : name;
    const id = `${point.latitude},${point.longitude}:${name.toLocaleLowerCase()}`;
    if (seen.has(id)) continue;
    seen.add(id);
    results.push({...point, label, name, address});
  }
  return results;
}

const VI_MANEUVER = Object.freeze({
  DEPART: 'Bắt đầu hành trình', STRAIGHT: 'Đi thẳng', FOLLOW: 'Tiếp tục đi theo đường',
  KEEP_LEFT: 'Giữ bên trái', KEEP_RIGHT: 'Giữ bên phải',
  BEAR_LEFT: 'Chếch trái', BEAR_RIGHT: 'Chếch phải',
  TURN_LEFT: 'Rẽ trái', TURN_RIGHT: 'Rẽ phải',
  SHARP_LEFT: 'Rẽ gấp trái', SHARP_RIGHT: 'Rẽ gấp phải',
  MAKE_UTURN: 'Quay đầu', TRY_MAKE_UTURN: 'Quay đầu nếu được phép',
  ENTER_MOTORWAY: 'Vào đường cao tốc', ENTER_FREEWAY: 'Vào đường cao tốc',
  ENTER_HIGHWAY: 'Vào quốc lộ', TAKE_EXIT: 'Đi theo lối ra',
  MOTORWAY_EXIT_LEFT: 'Rẽ vào lối ra bên trái', MOTORWAY_EXIT_RIGHT: 'Rẽ vào lối ra bên phải',
  ENTRANCE_RAMP: 'Đi vào đường dẫn', TAKE_FERRY: 'Lên phà',
  ROUNDABOUT_CROSS: 'Đi qua vòng xuyến', ROUNDABOUT_RIGHT: 'Qua vòng xuyến, rẽ phải',
  ROUNDABOUT_LEFT: 'Qua vòng xuyến, rẽ trái', ROUNDABOUT_BACK: 'Đi vòng quanh vòng xuyến',
  ARRIVE: 'Đến điểm kết thúc chặng đường bộ',
  ARRIVE_LEFT: 'Đến điểm kết thúc chặng đường bộ phía trái',
  ARRIVE_RIGHT: 'Đến điểm kết thúc chặng đường bộ phía phải',
});

function roadInstructions(route, distanceMeters) {
  const raw = route?.guidance?.instructions;
  if (!Array.isArray(raw)) return [];
  const instructions = [];
  let previousOffset = 0;
  for (const item of raw) {
    const point = normalizeJourneyCoordinate(item?.point);
    const offset = item?.routeOffsetInMeters;
    if (!point || !Number.isFinite(offset) || offset < previousOffset || offset > distanceMeters + 1) continue;
    const maneuver = typeof item?.maneuver === 'string' ? item.maneuver : '';
    const street = typeof item?.street === 'string' ? item.street.trim() : '';
    const roadNumbers = Array.isArray(item?.roadNumbers) ? item.roadNumbers.filter(s => typeof s === 'string').join('/') : '';
    const roadName = street || roadNumbers;
    const base = VI_MANEUVER[maneuver];
    const message = typeof item?.message === 'string' ? item.message.trim() : '';
    const preposition = ['STRAIGHT', 'FOLLOW', 'KEEP_LEFT', 'KEEP_RIGHT', 'BEAR_LEFT', 'BEAR_RIGHT'].includes(maneuver) ? ' trên ' : ' vào ';
    const text = base ? `${base}${roadName && !maneuver.startsWith('ARRIVE') && maneuver !== 'DEPART' ? preposition + roadName : ''}` : message;
    if (!text) continue;
    instructions.push({point: {latitude: point.latitude, longitude: point.longitude}, maneuver,
      text, street: roadName, routeOffsetMeters: offset,
      distanceFromPreviousMeters: Math.round(offset - previousOffset)});
    previousOffset = offset;
  }
  return instructions;
}

function roadGeometry(route) {
  if (!Array.isArray(route?.legs) || route.legs.length === 0) fail('OUTDOOR_ROUTE_UNAVAILABLE');
  const points = [];
  for (const leg of route.legs) {
    if (!Array.isArray(leg?.points) || leg.points.length < 2) fail('OUTDOOR_ROUTE_UNAVAILABLE');
    for (const [index, value] of leg.points.entries()) {
      const point = normalizeJourneyCoordinate(value);
      if (!point) fail('OUTDOOR_ROUTE_UNAVAILABLE');
      // A route leg boundary is a shared provider point. Do not turn a missing
      // piece into a straight segment, even if its endpoints are very close.
      const previous = points.at(-1);
      if (index === 0 && previous && (previous.latitude !== point.latitude ||
          previous.longitude !== point.longitude)) fail('OUTDOOR_ROUTE_UNAVAILABLE');
      // Road geometry has no indoor floor identity, even if extra fields are returned.
      points.push({latitude: point.latitude, longitude: point.longitude});
    }
  }
  const coordinates = normalizeJourneyCoordinates(points);
  if (coordinates.length < 2) fail('OUTDOOR_ROUTE_UNAVAILABLE');
  return {coordinates, points};
}

const nonnegative = value => Number.isFinite(value) && value >= 0 ? value : null;

// TomTom Calculate Route v1: sections index the provider polyline, BEFORE our
// adjacent-point deduplication. Slice that original array, never the UI geometry.
// https://docs.tomtom.com/routing-api/documentation/tomtom-maps/v1/calculate-route
function roadSections(route, points, sectionType) {
  const result = [];
  for (const section of Array.isArray(route?.sections) ? route.sections : []) {
    if (section?.sectionType !== sectionType) continue;
    const {startPointIndex: start, endPointIndex: end} = section;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end ||
        end < 0 || start >= points.length) continue;
    const startPointIndex = Math.max(0, start), endPointIndex = Math.min(points.length - 1, end);
    const coordinates = normalizeJourneyCoordinates(points.slice(startPointIndex, endPointIndex + 1));
    if (coordinates.length < 2) continue;
    const range = {startPointIndex, endPointIndex, coordinates};
    if (sectionType === 'TRAVEL_MODE') {
      if (typeof section.travelMode === 'string') result.push({...range, travelMode: section.travelMode});
      continue;
    }
    const magnitudeOfDelay = Number.isInteger(section.magnitudeOfDelay) &&
      section.magnitudeOfDelay >= 0 && section.magnitudeOfDelay <= 4 ? section.magnitudeOfDelay : null;
    result.push({...range,
      category: ['JAM', 'ROAD_WORK', 'ROAD_CLOSURE', 'OTHER'].includes(section.simpleCategory) ? section.simpleCategory : null,
      magnitudeOfDelay, severity: ['unknown', 'minor', 'moderate', 'major', 'indefinite'][magnitudeOfDelay] ?? 'unknown',
      delaySeconds: nonnegative(section.delayInSeconds), effectiveSpeedKmh: nonnegative(section.effectiveSpeedInKmh),
    });
  }
  return result;
}

/**
 * Request actual TomTom geometry for travelMode (default car), with traffic=true,
 * sectionType=traffic/travelMode and computeTravelTimeFor=all. For motorcycle and
 * pedestrian, prefer non-motorway roads and reject motorways or sections where
 * the provider says the requested mode is unavailable. Motorcycle is beta.
 * durationSeconds is the best-estimate travelTimeInSeconds, never delay + ETA.
 * Optional traffic metrics are null when absent/invalid, not fabricated zeros.
 */
export async function requestJourneyRoadRoute({
  origin, destination, apiKey, fetchImpl = fetch, signal, travelMode = 'car',
} = {}) {
  signal?.throwIfAborted();
  validateJourneyTravelMode(travelMode);
  const key = requireApiKey(apiKey);
  const from = normalizeJourneyCoordinate(origin);
  const to = normalizeJourneyCoordinate(destination);
  if (!from || !to) fail('INVALID_COORDINATE');
  const url = new URL('https://api.tomtom.com/routing/1/calculateRoute/' +
    `${from.latitude},${from.longitude}:${to.latitude},${to.longitude}/json`);
  url.searchParams.set('key', key);
  // Preserve sub-meter provider coordinates for close-zoom route rendering.
  url.searchParams.set('coordinatePrecision', 'full');
  url.searchParams.set('routeRepresentation', 'polyline');
  url.searchParams.set('traffic', 'true');
  url.searchParams.set('travelMode', travelMode);
  url.searchParams.set('departAt', 'now');
  url.searchParams.set('computeTravelTimeFor', 'all');
  url.searchParams.append('sectionType', 'traffic');
  url.searchParams.append('sectionType', 'travelMode');
  if (travelMode !== 'car') {
    // TomTom avoid is a preference; inspect its returned sections as well.
    url.searchParams.append('avoid', 'motorways');
    url.searchParams.append('sectionType', 'motorway');
  }
  url.searchParams.set('routeType', 'fastest');
  // vi-VN is not supported by TomTom v1 guidance; maneuver codes are localized in the UI.
  url.searchParams.set('instructionsType', 'text');
  url.searchParams.set('language', 'en-GB');
  const payload = await requestJson(url, {fetchImpl, signal});
  const route = Array.isArray(payload?.routes) ? payload.routes[0] : null;
  const {coordinates, points} = roadGeometry(route);
  if (travelMode !== 'car') {
    const sections = Array.isArray(route.sections) ? route.sections : [];
    const motorwayManeuver = Array.isArray(route.guidance?.instructions) &&
      route.guidance.instructions.some(item => typeof item?.maneuver === 'string' &&
        (item.maneuver.includes('MOTORWAY') || item.maneuver.includes('FREEWAY')));
    if (sections.some(section => section?.sectionType === 'MOTORWAY') || motorwayManeuver) {
      fail('OUTDOOR_MOTORWAY_RESTRICTED');
    }
    if (sections.some(section => section?.sectionType === 'TRAVEL_MODE' &&
        section.travelMode !== travelMode)) fail('OUTDOOR_TRAVEL_MODE_UNAVAILABLE');
  }
  const distanceMeters = route.summary?.lengthInMeters;
  const durationSeconds = route.summary?.travelTimeInSeconds;
  if (!Number.isFinite(distanceMeters) || distanceMeters < 0 ||
      !Number.isFinite(durationSeconds) || durationSeconds < 0) fail('OUTDOOR_ROUTE_UNAVAILABLE');
  const instructions = roadInstructions(route, distanceMeters);
  const travelModeSegments = roadSections(route, points, 'TRAVEL_MODE');
  return {coordinates, distanceMeters, durationSeconds, provider: 'TomTom', instructions,
    travelMode, travelModeBeta: travelMode === 'motorcycle',
    durationSource: travelMode === 'pedestrian' ? 'tomtom-pedestrian' : 'tomtom-traffic', durationEstimated: false,
    trafficDelaySeconds: nonnegative(route.summary.trafficDelayInSeconds),
    trafficLengthMeters: nonnegative(route.summary.trafficLengthInMeters),
    noTrafficDurationSeconds: nonnegative(route.summary.noTrafficTravelTimeInSeconds),
    historicTrafficDurationSeconds: nonnegative(route.summary.historicTrafficTravelTimeInSeconds),
    liveTrafficDurationSeconds: nonnegative(route.summary.liveTrafficIncidentsTravelTimeInSeconds),
    trafficSegments: roadSections(route, points, 'TRAFFIC'), travelModeSegments,
    hasUnsupportedTravelMode: travelModeSegments.some(section => section.travelMode !== travelMode),
  };
}

function boundariesMeet(a, b, tolerance) {
  return (a.floorId === undefined || b.floorId === undefined || a.floorId === b.floorId) &&
    journeyDistanceMeters(a, b) <= tolerance;
}

/** A connector is observed geometry in travel order, never an inferred straight line. */
export function getJourneyConnection({
  direction, indoorCoordinates, roadCoordinates, connectorCoordinates = null, maxGapMeters = 8,
} = {}) {
  const indoorBoundary = getIndoorHandoff({direction, coordinates: indoorCoordinates});
  if (!Number.isFinite(maxGapMeters) || maxGapMeters < 0) fail('INVALID_GAP_TOLERANCE');
  if (roadCoordinates == null || (Array.isArray(roadCoordinates) && roadCoordinates.length === 0)) {
    fail('OUTDOOR_ROUTE_UNAVAILABLE');
  }
  const road = normalizeJourneyCoordinates(roadCoordinates);
  const roadBoundary = direction === 'departure' ? road.at(-1) : road[0];
  const gapMeters = journeyDistanceMeters(indoorBoundary, roadBoundary);
  if (connectorCoordinates === null) {
    return {connected: boundariesMeet(indoorBoundary, roadBoundary, maxGapMeters),
      gapMeters, connectorCoordinates: []};
  }
  const connector = normalizeJourneyCoordinates(connectorCoordinates);
  const from = direction === 'departure' ? roadBoundary : indoorBoundary;
  const to = direction === 'departure' ? indoorBoundary : roadBoundary;
  const connected = connector.length >= 2 && boundariesMeet(from, connector[0], maxGapMeters) &&
    boundariesMeet(connector.at(-1), to, maxGapMeters);
  return {connected, gapMeters, connectorCoordinates: connected ? connector : []};
}
