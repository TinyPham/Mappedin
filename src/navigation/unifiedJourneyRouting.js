import {
  normalizeJourneyCoordinate,
  normalizeJourneyCoordinates,
  journeyDistanceMeters,
  requestJourneyRoadRoute,
  getJourneyConnection,
  WALKING_SPEED_MPS,
  validateJourneyTravelMode,
} from './fullJourneyRouting.js';

const GAP_TOLERANCE_METERS = 8;
const fail = code => {throw Object.assign(new Error(code), {code});};
const text = value => typeof value === 'string' ? value.trim() : '';
const floorOf = value => value?.floorId ?? value?.floor?.id;
const coordinateOf = node => node?.coordinate ?? node?.center ?? node?.anchor ?? node;
const nodeFloor = node => floorOf(coordinateOf(node)) ?? floorOf(node);
const validNode = node => node !== null && typeof node === 'object' && !Array.isArray(node);

/**
 * @typedef {import('./fullJourneyRouting.js').JourneyPoint} JourneyPoint
 * @typedef {import('./fullJourneyRouting.js').JourneyPointInput} JourneyPointInput
 * @typedef {JourneyPointInput & {id?: string, mappedinId?: string, kind?: string, name?: string, label?: string,
 *   coordinate?: JourneyPointInput|null, center?: JourneyPointInput|null, anchor?: JourneyPointInput|null}} JourneyNode
 * @typedef {{coordinates: readonly JourneyPointInput[], distance?: number|null, distanceMeters?: number|null,
 *   duration?: number|null, durationSeconds?: number|null, instructions?: readonly unknown[]}} JourneyDirections
 * @typedef {{direction: import('./fullJourneyRouting.js').JourneyDirection, indoorNode: JourneyNode,
 *   outdoorNode: JourneyNode, signal: AbortSignal|undefined}} HandoffRequest
 * @typedef {{
 *   nodes?: readonly JourneyNode[], apiKey?: string, fetchImpl?: typeof fetch, signal?: AbortSignal,
 *   getIndoorDirections?: (from: JourneyNode, to: JourneyNode) =>
 *     JourneyDirections|null|undefined|PromiseLike<JourneyDirections|null|undefined>,
 *   resolveHandoff?: (request: HandoffRequest) =>
 *     JourneyNode|null|undefined|PromiseLike<JourneyNode|null|undefined>,
 *   resolveConnector?: (request: HandoffRequest & {handoff: JourneyNode, roadBoundary: JourneyPoint}) =>
 *     readonly JourneyPointInput[]|JourneyDirections|null|undefined|
 *     PromiseLike<readonly JourneyPointInput[]|JourneyDirections|null|undefined>,
 *   travelMode?: string, walkingSpeedMps?: number
 * }} UnifiedJourneyOptions
 */

/** Coordinates alone never classify a native SDK object as outdoor. */
export function isOutdoorJourneyNode(node) {
  return validNode(node) && node.kind === 'outdoor';
}

/** Create an explicit place value; never copy SDK objects or their floor metadata. */
export function createOutdoorJourneyNode(place) {
  const coordinate = normalizeJourneyCoordinate(place);
  if (!coordinate) fail('INVALID_OUTDOOR_NODE');
  const {latitude, longitude} = coordinate;
  const label = text(place.label) || text(place.name) || `${latitude}, ${longitude}`;
  return {kind: 'outdoor', id: text(place.id) || `outdoor:${latitude},${longitude}`,
    label, name: text(place.name) || label, latitude, longitude};
}

/** The floor-name callback receives (floorId, originalName), as in the map UI. */
export function getJourneyNodeSubtitle(node, {getFloorName} = {}) {
  if (isOutdoorJourneyNode(node)) {
    const point = normalizeJourneyCoordinate(node);
    return point ? `${point.latitude}, ${point.longitude}` : '';
  }
  const floor = node?.floor ?? coordinateOf(node)?.floor;
  const name = text(floor?.name);
  const id = nodeFloor(node);
  return (id != null && typeof getFloorName === 'function' ? text(getFloorName(id, name)) : '') || name;
}

function samePoint(a, b) {
  return a.latitude === b.latitude && a.longitude === b.longitude && a.floorId === b.floorId;
}

function boundariesMeet(a, b) {
  return (a.floorId == null || b.floorId == null || a.floorId === b.floorId) &&
    journeyDistanceMeters(a, b) <= GAP_TOLERANCE_METERS;
}

function pathDistance(coordinates) {
  return coordinates.slice(1).reduce((sum, point, i) =>
    sum + journeyDistanceMeters(coordinates[i], point), 0);
}

function metric(value, fallback, errorCode) {
  if (value == null) return fallback;
  if (!Number.isFinite(value) || value < 0) fail(errorCode);
  return value;
}

function assertEndpointFloor(node) {
  const coordinate = coordinateOf(node);
  const floors = [node?.floorId, node?.floor?.id, coordinate?.floorId, coordinate?.floor?.id]
    .filter(value => value != null && value !== '');
  if (new Set(floors).size > 1) fail('INDOOR_ROUTE_FLOOR_MISMATCH');
}

function indoorCoordinates(directions, from, to) {
  assertEndpointFloor(from);
  assertEndpointFloor(to);
  const raw = directions?.coordinates;
  if (!Array.isArray(raw) || raw.length < (from === to ? 1 : 2)) fail('INVALID_INDOOR_ROUTE');
  const fromFloor = nodeFloor(from), toFloor = nodeFloor(to);
  const knownFloors = new Set([fromFloor, toFloor].filter(value => value != null && value !== ''));
  const coordinates = Array.from(raw, value => {
    if (value?.floorId != null && value?.floor?.id != null && value.floorId !== value.floor.id) {
      fail('INDOOR_ROUTE_FLOOR_MISMATCH');
    }
    const point = normalizeJourneyCoordinate(value);
    if (!point) fail('INVALID_INDOOR_ROUTE');
    if (point.floorId != null) knownFloors.add(point.floorId);
    return point;
  });
  for (const point of coordinates) {
    if (point.floorId == null) {
      if (knownFloors.size !== 1) fail('INDOOR_ROUTE_FLOOR_REQUIRED');
      point.floorId = knownFloors.values().next().value;
    }
  }
  if ((fromFloor != null && coordinates[0].floorId !== fromFloor) ||
      (toFloor != null && coordinates.at(-1).floorId !== toFloor)) fail('INDOOR_ROUTE_FLOOR_MISMATCH');
  const normalized = normalizeJourneyCoordinates(coordinates);
  if (normalized.length < (from === to ? 1 : 2)) fail('INVALID_INDOOR_ROUTE');
  return normalized;
}

function gapLeg(from, to, reason) {
  return {kind: 'gap', coordinates: [from, to], distanceMeters: 0,
    durationSeconds: null, instructions: [], gapMeters: journeyDistanceMeters(from, to),
    renderable: false, reason};
}

/**
 * Route ordered native indoor objects and explicit outdoor place values.
 *
 * getIndoorDirections(from, to) returns native SDK directions; endpoints and
 * directions are retained by reference. Missing indoor distance is measured from
 * geometry; missing duration is estimated at walkingSpeedMps (default 1.4 m/s),
 * with durationEstimated=true and durationSource='walking-speed'. Supplied native
 * durations use durationSource='mappedin'. All indoor/connector legs are pedestrian.
 * A zero-distance floor transition without provider time stays null/'unknown':
 * latitude/longitude alone cannot estimate lift/stair travel or waiting time.
 * travelMode defaults to car and is sent unchanged to every outdoor request.
 *
 * resolveHandoff({direction, indoorNode, outdoorNode, signal}) returns a native
 * indoor door. Departure means outdoor -> indoor; arrival means indoor -> outdoor.
 * Returning indoorNode itself omits the indoor SDK request/leg; its one observed
 * boundary coordinate still participates in connection and gap validation.
 * resolveConnector is OPTIONAL, with no SDK fallback. If supplied, it receives
 * {direction, handoff, roadBoundary, indoorNode, outdoorNode, signal} and returns
 * observed coordinates in travel order (or {coordinates, distanceMeters,
 * durationSeconds, instructions}). Callers should bound SDK connector work with
 * a timeout; cancellation releases our wait but cannot stop native SDK work.
 *
 * Render each non-gap leg separately. The aggregate coordinates additionally
 * contain null separators at gaps; never filter them out to build a single line.
 * Gaps contribute no travel distance and make total duration unknown.
 * knownDurationSeconds sums routed leg durations INCLUDING walking estimates;
 * estimatedDurationSeconds is the subset estimated locally, never an ETA for gaps.
 * hasUnroutedGaps flags missing geometry; hasEstimatedDuration flags local estimates.
 * hasUnknownDuration includes both unrouted gaps and routed legs without time.
 * Road metadata is retained per leg; aggregate trafficSegments add original legIndex.
 * @param {UnifiedJourneyOptions} [options]
 */
export async function planUnifiedJourney({
  nodes, apiKey, fetchImpl, signal, getIndoorDirections, resolveHandoff, resolveConnector,
  travelMode = 'car', walkingSpeedMps = WALKING_SPEED_MPS,
} = {}) {
  const check = () => signal?.throwIfAborted();
  // Race caller cancellation even when a native SDK promise ignores the signal.
  const guarded = async operation => {
    check();
    let onAbort;
    try {
      const pending = Promise.resolve().then(() => {check(); return operation();});
      const value = signal ? await Promise.race([pending, new Promise((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, {once: true});
      })]) : await pending;
      check();
      return value;
    } catch (error) {
      check();
      throw error;
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  };
  check();
  validateJourneyTravelMode(travelMode);
  if (!Number.isFinite(walkingSpeedMps) || walkingSpeedMps <= 0) fail('INVALID_WALKING_SPEED');
  if (!Array.isArray(nodes) || nodes.length < 2 || Array.from(nodes).some(node =>
    !validNode(node) || (isOutdoorJourneyNode(node) && !normalizeJourneyCoordinate(node)))) {
    fail('INVALID_JOURNEY_NODES');
  }
  // Snapshot order without cloning native objects or invoking their enumerable getters.
  const orderedNodes = nodes.slice();
  const hasOutdoor = orderedNodes.some(isOutdoorJourneyNode);
  const hasIndoor = orderedNodes.some(node => !isOutdoorJourneyNode(node));
  if (hasOutdoor && hasIndoor && typeof resolveHandoff !== 'function') fail('HANDOFF_RESOLVER_REQUIRED');

  const walkingMetrics = (distanceMeters, suppliedDuration, durationSource, errorCode, coordinates) => {
    const vertical = coordinates.some((point, index) => index > 0 && point.floorId != null &&
      coordinates[index - 1].floorId != null && point.floorId !== coordinates[index - 1].floorId);
    const durationUnknown = suppliedDuration == null && distanceMeters === 0 && vertical;
    const durationEstimated = suppliedDuration == null && !durationUnknown;
    return {distanceMeters,
      durationSeconds: durationUnknown ? null : metric(suppliedDuration, Math.ceil(distanceMeters / walkingSpeedMps), errorCode),
      travelMode: 'pedestrian', durationEstimated,
      durationSource: durationUnknown ? 'unknown' : durationEstimated ? 'walking-speed' : durationSource,
      ...(durationEstimated ? {walkingSpeedMps} : {}),
    };
  };
  const indoorLeg = async (from, to) => {
    if (typeof getIndoorDirections !== 'function') fail('INDOOR_DIRECTIONS_REQUIRED');
    const directions = await guarded(() => getIndoorDirections(from, to));
    const coordinates = indoorCoordinates(directions, from, to);
    return {kind: 'indoor', from, to, directions, coordinates,
      ...walkingMetrics(metric(directions.distanceMeters ?? directions.distance,
        pathDistance(coordinates), 'INVALID_INDOOR_ROUTE'),
        directions.durationSeconds ?? directions.duration, 'mappedin', 'INVALID_INDOOR_ROUTE', coordinates),
      instructions: Array.isArray(directions.instructions) ? directions.instructions : [],
    };
  };
  const roadLeg = async (from, to, origin = from, destination = to) => {
    const road = await guarded(() => requestJourneyRoadRoute({origin, destination, apiKey, fetchImpl, signal, travelMode}));
    return {...road, kind: 'road', from, to};
  };
  const legs = [];
  const append = leg => {
    const previous = legs.at(-1);
    if (previous && previous.kind !== 'gap' && leg.kind !== 'gap' &&
        !boundariesMeet(previous.coordinates.at(-1), leg.coordinates[0])) {
      legs.push(gapLeg(previous.coordinates.at(-1), leg.coordinates[0], 'DISCONNECTED_LEGS'));
    }
    legs.push(leg);
  };

  for (let index = 1; index < orderedNodes.length; index++) {
    check();
    const from = orderedNodes[index - 1], to = orderedNodes[index];
    const fromOutdoor = isOutdoorJourneyNode(from), toOutdoor = isOutdoorJourneyNode(to);
    if (!fromOutdoor && !toOutdoor) {
      append(await indoorLeg(from, to));
      continue;
    }
    if (fromOutdoor && toOutdoor) {
      append(await roadLeg(from, to));
      continue;
    }
    const direction = fromOutdoor ? 'departure' : 'arrival';
    const indoorNode = fromOutdoor ? to : from, outdoorNode = fromOutdoor ? from : to;
    const handoff = await guarded(() => resolveHandoff({direction, indoorNode, outdoorNode, signal}));
    if (!validNode(handoff) || isOutdoorJourneyNode(handoff) ||
        !normalizeJourneyCoordinate(coordinateOf(handoff))) fail('INVALID_HANDOFF');
    // Validate indoor geometry before requesting any road route.
    const indoor = handoff === indoorNode ? null :
      await indoorLeg(fromOutdoor ? handoff : indoorNode, fromOutdoor ? indoorNode : handoff);
    const boundaryCoordinates = indoor?.coordinates ??
      indoorCoordinates({coordinates: [coordinateOf(handoff)]}, handoff, handoff);
    const indoorBoundary = fromOutdoor ? boundaryCoordinates[0] : boundaryCoordinates.at(-1);
    const road = await roadLeg(fromOutdoor ? outdoorNode : handoff, fromOutdoor ? handoff : outdoorNode,
      fromOutdoor ? outdoorNode : indoorBoundary, fromOutdoor ? indoorBoundary : outdoorNode);
    const connectionInput = {direction, indoorCoordinates: boundaryCoordinates, roadCoordinates: road.coordinates};
    let connection = getJourneyConnection(connectionInput);
    let connector = null;
    const roadBoundary = fromOutdoor ? road.coordinates.at(-1) : road.coordinates[0];
    if (!connection.connected && typeof resolveConnector === 'function') {
      try {
        const observed = await guarded(() => resolveConnector({direction, handoff, roadBoundary,
          indoorNode, outdoorNode, signal}));
        if (observed != null) {
          connection = getJourneyConnection({...connectionInput,
            connectorCoordinates: Array.isArray(observed) ? observed : observed.coordinates});
          if (connection.connected && connection.connectorCoordinates.length) {
            const coordinates = connection.connectorCoordinates;
            connector = {kind: 'connector', coordinates,
              ...walkingMetrics(metric(observed.distanceMeters ?? observed.distance,
                pathDistance(coordinates), 'INVALID_CONNECTOR'),
                observed.durationSeconds ?? observed.duration, 'connector', 'INVALID_CONNECTOR', coordinates),
              instructions: Array.isArray(observed.instructions) ? observed.instructions : [],
            };
          }
        }
      } catch {
        check();
        // Optional connector failure never destroys the usable road/indoor legs.
        connection = getJourneyConnection(connectionInput);
      }
    }
    if (fromOutdoor) append(road);
    else if (indoor) append(indoor);
    if (connector) append(connector);
    else if (!connection.connected) legs.push(gapLeg(fromOutdoor ? roadBoundary : indoorBoundary,
      fromOutdoor ? indoorBoundary : roadBoundary, 'UNCONNECTED_HANDOFF'));
    if (!fromOutdoor) append(road);
    else if (indoor) append(indoor);
  }
  check();
  const gaps = legs.filter(leg => leg.kind === 'gap');
  const coordinates = [];
  const appendPoint = point => {
    const previous = coordinates.at(-1);
    if (!previous || !samePoint(previous, point)) coordinates.push(point);
  };
  for (const leg of legs) {
    if (leg.kind === 'gap') {
      appendPoint(leg.coordinates[0]);
      coordinates.push(null);
      appendPoint(leg.coordinates[1]);
      continue;
    }
    for (const point of leg.coordinates) appendPoint(point);
  }
  const knownDurationSeconds = legs.reduce((sum, leg) => sum + (leg.durationSeconds ?? 0), 0);
  const estimatedDurationSeconds = legs.reduce((sum, leg) => sum + (leg.durationEstimated ? leg.durationSeconds : 0), 0);
  const roads = legs.filter(leg => leg.kind === 'road');
  return {legs, coordinates, travelMode, walkingSpeedMps,
    totalDistanceMeters: legs.reduce((sum, leg) => sum + leg.distanceMeters, 0),
    totalDurationSeconds: legs.some(leg => leg.durationSeconds == null) ? null :
      knownDurationSeconds,
    knownDurationSeconds, estimatedDurationSeconds,
    hasUnknownDuration: legs.some(leg => leg.durationSeconds == null),
    hasEstimatedDuration: legs.some(leg => leg.durationEstimated), hasUnroutedGaps: gaps.length > 0,
    trafficDelaySeconds: roads.length && roads.every(leg => leg.trafficDelaySeconds !== null) ?
      roads.reduce((sum, leg) => sum + leg.trafficDelaySeconds, 0) : null,
    trafficSegments: legs.flatMap((leg, legIndex) => (leg.trafficSegments ?? []).map(segment => ({...segment, legIndex}))),
    hasOutdoor, hasIndoor, connected: gaps.length === 0, gaps};
}
