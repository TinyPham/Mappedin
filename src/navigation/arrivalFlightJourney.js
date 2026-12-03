import {normalizeJourneyCoordinate, journeyDistanceMeters} from './fullJourneyRouting.js';
import {airTrackLatitudeAt} from './airTrackProjection.js';
import {planUnifiedJourney,isOutdoorJourneyNode} from './unifiedJourneyRouting.js';

const AIR_SPEED_MPS = 230;
const RADIANS = Math.PI / 180;
const text = value => typeof value === 'string' ? value.trim() : '';
const codeOf = value => text(value).toUpperCase();
const fail = code => { throw Object.assign(new Error(code), {code}); };
const nonnegative = value => Number.isFinite(value) && value >= 0;
const coordinateOf = node => node?.coordinate ?? node?.center ?? node?.anchor ?? node;
const samePoint = (a, b) => a?.latitude === b?.latitude && a?.longitude === b?.longitude &&
  a?.floorId === b?.floorId;

/**
 * Keep the terminal portion usable if the optional final road extension fails.
 * @param {import('./unifiedJourneyRouting.js').UnifiedJourneyOptions} options
 */
export async function planArrivalGroundJourney(options, planGround = planUnifiedJourney) {
  const nodes=options.nodes||[],outside=nodes.findIndex(isOutdoorJourneyNode);
  options.signal?.throwIfAborted();
  try {
    if(outside>=0&&!options.apiKey)fail('MISSING_ROUTE_API_KEY');
    return await planGround(options);
  } catch(error) {
    options.signal?.throwIfAborted();
    if(outside<2 || outside!==nodes.length-1)throw error;
    const partial=await planGround({...options,nodes:nodes.slice(0,outside)});
    options.signal?.throwIfAborted();
    const from=partial.coordinates.filter(Boolean).at(-1),to=geographic(nodes[outside]);
    if(!from||!to)throw error;
    const gap={kind:'gap',reason:'OUTDOOR_ROUTE_UNAVAILABLE',coordinates:[from,to],
      distanceMeters:0,durationSeconds:null,gapMeters:journeyDistanceMeters(from,to),instructions:[],renderable:false};
    return {...partial,legs:[...partial.legs,gap],coordinates:[...partial.coordinates,null,to],
      gaps:[...(partial.gaps||[]),gap],connected:false,hasOutdoor:true,hasUnknownDuration:true,
      hasUnroutedGaps:true,totalDurationSeconds:null,outdoorRoutingError:{code:error.code||error.message}};
  }
}

// Air coordinates are geographic values only, even when sourced from a native gate.
function geographic(value) {
  const p = normalizeJourneyCoordinate(value);
  return p ? {latitude: p.latitude, longitude: p.longitude} : null;
}

function arrivalAirports(flight) {
  if (codeOf(flight?.ArrDep) !== 'A') fail('ARRIVAL_FLIGHT_REQUIRED');
  const match = /^([A-Z]{3,4})\s*-\s*([A-Z]{3,4})$/.exec(codeOf(flight?.Route));
  if (!match) fail('INVALID_ARRIVAL_ROUTE');
  const [, sourceCode, destinationCode] = match;
  // This terminal's arrival direction is explicit; never reverse a route to fit it.
  if (!['LTH', 'VVLT'].includes(destinationCode) || ['LTH', 'VVLT'].includes(sourceCode)) {
    fail('ARRIVAL_ROUTE_DIRECTION_MISMATCH');
  }
  const originAirport = flight.OriginAirport, destinationAirport = flight.DestinationAirport;
  for (const [airport, code, role] of [[originAirport, sourceCode, 'ORIGIN'],
    [destinationAirport, destinationCode, 'DESTINATION']]) {
    if (!airport || !text(airport.name)) fail(`ARRIVAL_${role}_AIRPORT_REQUIRED`);
    if (![codeOf(airport.iataCode), codeOf(airport.icaoCode)].includes(code)) {
      fail(`ARRIVAL_${role}_AIRPORT_MISMATCH`);
    }
  }
  const originCoordinate = geographic(originAirport);
  if (!originCoordinate) fail('ARRIVAL_ORIGIN_COORDINATE_REQUIRED');
  return {sourceCode, destinationCode, originAirport, destinationAirport, originCoordinate};
}

/** Pure airport-origin value, resolved ONLY from the arrival Route and matching metadata.
 * Throws an Error with a stable code for invalid direction, airport or coordinate data.
 */
export function createArrivalAirOrigin(flight) {
  const {sourceCode, originAirport, originCoordinate} = arrivalAirports(flight);
  const name = text(originAirport.name);
  return {kind: 'outdoor', journeyRole: 'arrival-air-origin', id: `arrival-air-origin:${sourceCode}`,
    name, label: `${name} (${sourceCode})`, ...originCoordinate, airportCode: sourceCode};
}

/** Distinguishes airport origins from ordinary road endpoints and native SDK objects. */
export function isArrivalAirOrigin(node) {
  return node?.kind === 'outdoor' && node.journeyRole === 'arrival-air-origin';
}

const dot = (a, b) => a.reduce((sum, value, index) => sum + value * b[index], 0);
const unit = v => { const length = Math.hypot(...v); return v.map(x => x / length); };
function vector(p) {
  const lat = p.latitude * RADIANS, lon = p.longitude * RADIANS;
  return [Math.cos(lat) * Math.cos(lon), Math.cos(lat) * Math.sin(lon), Math.sin(lat)];
}

// Slerp in an orthonormal basis avoids division by sin(pi). Exact antipodes have
// no unique shortest arc: use a deterministic perpendicular plane, still simulated.
export function sphericalInterpolator(from, to) {
  const a = vector(from), b = vector(to), cosine = Math.max(-1, Math.min(1, dot(a, b)));
  const projection = b.map((x, i) => x - cosine * a[i]);
  const sine = Math.hypot(...projection), angle = Math.atan2(sine, cosine);
  let tangent;
  if (sine > 1e-12) tangent = unit(projection);
  else {
    const axis = [0, 0, 0];
    // Choose by absolute component, including vectors whose components are negative.
    const index = a.map(Math.abs).indexOf(Math.min(...a.map(Math.abs)));
    axis[index] = 1;
    tangent = unit(axis.map((x, i) => x - dot(axis, a) * a[i]));
  }
  return fraction => {
    if (fraction === 0) return {...from};
    if (fraction === 1) return {...to};
    const v = angle < 1e-8 ? unit(a.map((x, i) => x * (1 - fraction) + b[i] * fraction)) :
      a.map((x, i) => x * Math.cos(angle * fraction) + tangent[i] * Math.sin(angle * fraction));
    return {latitude: Math.atan2(v[2], Math.hypot(v[0], v[1])) / RADIANS,
      longitude: Math.atan2(v[1], v[0]) / RADIANS};
  };
}

export function splitAntimeridian(coordinates,{projected=false}={}) {
  const segments = [[coordinates[0]]];
  for (let i = 1; i < coordinates.length; i++) {
    const a = coordinates[i - 1], b = coordinates[i];
    if (Math.abs(b.longitude - a.longitude) > 180) {
      const boundary = a.longitude >= 0 ? 180 : -180;
      const interpolate = sphericalInterpolator(a, b);
      let low = 0, high = 1;
      for (let step = 0; step < 48; step++) {
        const mid = (low + high) / 2, p = interpolate(mid);
        const unwrapped = p.longitude + (boundary > 0 && p.longitude < 0 ? 360 :
          boundary < 0 && p.longitude > 0 ? -360 : 0);
        if (boundary > 0 ? unwrapped < boundary : unwrapped > boundary) low = mid;
        else high = mid;
      }
      const unwrappedLongitude=b.longitude+(boundary>0?360:-360);
      const projectedFraction=unwrappedLongitude===a.longitude?0:(boundary-a.longitude)/(unwrappedLongitude-a.longitude);
      const latitude = projected?airTrackLatitudeAt(a.latitude,b.latitude,projectedFraction):interpolate((low + high) / 2).latitude;
      segments.at(-1).push({latitude, longitude: boundary});
      segments.push([{latitude, longitude: -boundary}]);
    }
    segments.at(-1).push(b);
  }
  return segments;
}

/** Great-circle illustration, never an observed track, runway/taxi route or actual ETA.
 * coordinates: 2..512 floorless points, ~10km spacing until the cap is reached.
 * Render geometrySegments separately at the antimeridian; coordinates stays ordered
 * for geographic timing/heading. durationSeconds uses only the documented airspeed.
 */
export function buildArrivalAirLeg({flight, origin, arrivalCoordinate} = {}) {
  const {sourceCode, destinationCode, destinationAirport} = arrivalAirports(flight);
  const expected = createArrivalAirOrigin(flight);
  if (origin != null && (!isArrivalAirOrigin(origin) || origin.airportCode !== expected.airportCode ||
      origin.latitude !== expected.latitude || origin.longitude !== expected.longitude)) {
    fail('ARRIVAL_AIR_ORIGIN_MISMATCH');
  }
  const from = origin ?? expected, start = geographic(from);
  let end = geographic(destinationAirport);
  if (!end && (destinationAirport.latitude != null || destinationAirport.longitude != null)) {
    fail('INVALID_ARRIVAL_DESTINATION_COORDINATE');
  }
  const arrivalCoordinateSource = end ? 'destination-airport' : 'assigned-gate-reference';
  end ??= geographic(arrivalCoordinate);
  if (!end) fail('ARRIVAL_REFERENCE_COORDINATE_REQUIRED');
  const distanceMeters = journeyDistanceMeters(start, end);
  const intervals = Math.max(1, Math.min(511, Math.ceil(distanceMeters / 10_000)));
  const interpolate = sphericalInterpolator(start, end);
  const coordinates = Array.from({length: intervals + 1}, (_, i) => interpolate(i / intervals));
  const geometrySegments = splitAntimeridian(coordinates);
  const instructions = [{text: `Mô phỏng chặng bay ${sourceCode} → ${destinationCode} (không phải quỹ đạo bay thực tế)`,point:start}];
  if (arrivalCoordinateSource === 'assigned-gate-reference') instructions.push({text:
    'Điểm đến minh họa tại gate đến được phân công; không phải đường băng hoặc đường lăn thực tế.',point:end});
  return {kind: 'air', travelMode: 'airplane', from, to: end, flight, coordinates,
    geometrySegments, crossesAntimeridian: geometrySegments.length > 1,
    arrivalCoordinateSource, distanceMeters, durationSeconds: Math.ceil(distanceMeters / AIR_SPEED_MPS),
    durationEstimated: true, durationSource: 'simulation-air-speed', simulationAirSpeedMps: AIR_SPEED_MPS,
    simulated: true, geometrySource: 'great-circle-simulation', instructions};
}

function accessGap(from, to) {
  return {kind: 'gap', reason: 'AIR_ARRIVAL_ACCESS', coordinates: [from, to],
    distanceMeters: 0, durationSeconds: null, gapMeters: journeyDistanceMeters(from, to),
    renderable: false, instructions: []};
}

function flattened(legs) {
  const result = [];
  const append = p => { if (p == null || !samePoint(result.at(-1), p)) result.push(p); };
  for (const leg of legs) {
    if (leg.kind === 'gap') {
      append(leg.coordinates[0]); append(null); append(leg.coordinates.at(-1));
    } else for (const p of leg.coordinates) append(p);
  }
  return result;
}

function metricSum(legs, field, predicate = () => true) {
  return legs.filter(l => l.kind !== 'gap' && predicate(l))
    .reduce((sum, l) => sum + (nonnegative(l[field]) ? l[field] : 0), 0);
}

/** Prepend air + explicit unverified arrival access to an existing unified journey.
 * Native legs/directions/nodes and ground metadata remain by reference. AGATE is
 * always retained in ordered geometry and endpointMarkers, including when the
 * ground route begins at a different 1F anchor. Neither access gap is renderable.
 * Ground origin is available as groundOrigin and groundJourney.origin; journey
 * origin is the airport. Existing destination/context/stopovers remain untouched.
 * Any access gap keeps totalDurationSeconds null; known/estimated durations are
 * subtotals only. Unknown ground distance is never turned into zero travel.
 */
export function composeArrivalFlightJourney({airLeg, groundJourney, gate} = {}) {
  if (airLeg?.kind !== 'air' || airLeg.simulated !== true || !isArrivalAirOrigin(airLeg.from) ||
      !Array.isArray(airLeg.coordinates) || airLeg.coordinates.length < 2 ||
      airLeg.coordinates.some(p => !geographic(p) || p.floorId != null || p.floor != null) ||
      !nonnegative(airLeg.distanceMeters) || !nonnegative(airLeg.durationSeconds)) fail('INVALID_ARRIVAL_AIR_LEG');
  const nativeGate = coordinateOf(gate), gateCoordinate = normalizeJourneyCoordinate(nativeGate);
  const gateFloors = [gate?.floorId, gate?.floor?.id, nativeGate?.floorId, nativeGate?.floor?.id]
    .filter(value => value != null && value !== '');
  if (!gateCoordinate || new Set(gateFloors).size !== 1) fail('INVALID_ARRIVAL_GATE');
  gateCoordinate.floorId = gateFloors[0];
  const groundLegs = groundJourney?.legs;
  if (!Array.isArray(groundLegs) || !groundLegs.length || groundLegs.some(l =>
    !['indoor', 'road', 'connector', 'gap'].includes(l?.kind) || !Array.isArray(l.coordinates) ||
    !l.coordinates.length)) fail('INVALID_ARRIVAL_GROUND_JOURNEY');
  const groundStart = normalizeJourneyCoordinate(groundLegs[0].coordinates[0]);
  if (!groundStart) fail('INVALID_ARRIVAL_GROUND_JOURNEY');
  const prefix = [airLeg, accessGap(airLeg.coordinates.at(-1), gateCoordinate)];
  if (!samePoint(gateCoordinate, groundStart)) prefix.push(accessGap(gateCoordinate, groundStart));
  const legs = [...prefix, ...groundLegs], gaps = legs.filter(l => l.kind === 'gap');
  const knownGround = nonnegative(groundJourney.knownDurationSeconds) ? groundJourney.knownDurationSeconds :
    metricSum(groundLegs, 'durationSeconds');
  const estimatedGround = nonnegative(groundJourney.estimatedDurationSeconds) ? groundJourney.estimatedDurationSeconds :
    metricSum(groundLegs, 'durationSeconds', l => l.durationEstimated);
  const groundDistance = groundJourney.totalDistanceMeters !== undefined ? groundJourney.totalDistanceMeters :
    groundLegs.some(l => l.kind !== 'gap' && !nonnegative(l.distanceMeters)) ? null :
      metricSum(groundLegs, 'distanceMeters');
  const coordinates = flattened(prefix);
  // Preserve all original separators, including missing geometry within a ground leg.
  for (const p of groundJourney.coordinates ?? flattened(groundLegs)) {
    if (p == null || !samePoint(coordinates.at(-1), p)) coordinates.push(p);
  }
  return {...groundJourney, legs, coordinates, gaps, groundJourney,
    groundOrigin: groundJourney.origin ?? groundLegs[0].from,
    origin: airLeg.from, gate, hasAir: true, hasOutdoor: true,
    endpointMarkers: [{role: 'air-origin', node: airLeg.from, coordinate: airLeg.coordinates[0]},
      {role: 'arrival-gate', node: gate, coordinate: gateCoordinate}, ...(groundJourney.endpointMarkers ?? [])],
    totalDistanceMeters: nonnegative(groundDistance) ? airLeg.distanceMeters + groundDistance : null,
    totalDurationSeconds: null, knownDurationSeconds: airLeg.durationSeconds + knownGround,
    estimatedDurationSeconds: airLeg.durationSeconds + estimatedGround,
    hasUnknownDuration: true, hasEstimatedDuration: true, hasUnroutedGaps: true, connected: false,
    trafficSegments: (groundJourney.trafficSegments ?? groundLegs.flatMap((l, legIndex) =>
      (l.trafficSegments ?? []).map(s => ({...s, legIndex}))))
      .map(s => ({...s, legIndex: s.legIndex + prefix.length}))};
}
