import {listTerminalDoors} from './terminalAccessDoors.js';

/**
 * @typedef {ReturnType<typeof listTerminalDoors>[number]} TerminalDoor
 * @typedef {{latitude?: number, longitude?: number, lat?: number, lng?: number,
 *   floorId?: string|null, floor?: {id: string}|null}} MappedPoint
 * @typedef {MappedPoint & {id?: string, mappedinId?: string, name?: string, coordinate?: MappedPoint|null,
 *   anchor?: MappedPoint|null, center?: MappedPoint|null, centroid?: MappedPoint|null, position?: MappedPoint|null,
 *   entrances?: readonly MappedPoint[], navigableNodes?: readonly MappedPoint[]}} MappedRouteNode
 * @typedef {{coordinates: readonly MappedPoint[], distance: number}} RoutableDirections
 */

/**
 * The outdoor handoff and the indoor route must target the same assigned counter.
 * @template {object} Node
 * @param {{
 *   flight?: {PrimaryCheckIn_MappedinID?: string|null}|null,
 *   counters?: readonly {CheckIn_MappedinID?: string|null}[],
 *   resolveObject?: (mappedinId: string) => Node|null|undefined
 * }} [options]
 */
export function resolveFlightPrimaryCheckIn({flight,counters=[],resolveObject}={}) {
  if(typeof resolveObject!=='function') return null;
  const ids=[flight?.PrimaryCheckIn_MappedinID,...counters.map(counter=>counter.CheckIn_MappedinID)];
  for(const id of ids) {
    if(!id) continue;
    const object=resolveObject(id);
    if(object) return object;
  }
  return null;
}

function coordinateOf(value) {
  if (!value) return null;
  const latitude = value.latitude ?? value.lat;
  const longitude = value.longitude ?? value.lng;
  if (Number.isFinite(latitude) && Number.isFinite(longitude)) return {latitude, longitude};
  for (const nested of [value.coordinate, value.anchor, value.center, value.centroid, value.position,
    value.entrances?.[0], value.navigableNodes?.[0]]) {
    const coordinate = coordinateOf(nested);
    if (coordinate) return coordinate;
  }
  return null;
}

function distanceMeters(a, b) {
  const dLat = (b.latitude-a.latitude)*Math.PI/180;
  const dLon = (b.longitude-a.longitude)*Math.PI/180;
  const haversine = Math.sin(dLat/2)**2 + Math.cos(a.latitude*Math.PI/180)*
    Math.cos(b.latitude*Math.PI/180)*Math.sin(dLon/2)**2;
  return 6371000*2*Math.atan2(Math.sqrt(haversine),Math.sqrt(1-haversine));
}

/** Nearest observed 3F hall entrance, by horizontal distance on the Mappedin map.
 *  No fabricated coordinates are used, and this does not claim shortest walking distance.
 * @param {{target?: MappedRouteNode|null, doors?: readonly TerminalDoor[],
 *   resolveObject?: (mappedinId: string) => MappedRouteNode|null|undefined}} [options]
 */
export function selectNearestMappedDoor({target,doors=listTerminalDoors('terminal-access'),resolveObject}={}) {
  const origin = coordinateOf(target);
  if (!origin || typeof resolveObject !== 'function') return null;
  const candidates = doors.filter(door=>door.kind==='terminal-access' && door.floorCode==='3F')
    .map(door=>{
      const coordinate=coordinateOf(resolveObject(door.mappedinId));
      return coordinate ? {door,distanceMeters:distanceMeters(origin,coordinate)} : null;
    }).filter(Boolean);
  candidates.sort((a,b)=>a.distanceMeters-b.distanceMeters ||
    a.door.code.localeCompare(b.door.code,undefined,{numeric:true}));
  return candidates[0] || null;
}

/**
 * Uses actual Mappedin route distance; missing or disconnected doors are excluded.
 * @template {object} Node
 * @param {{target?: Node|null, doors?: readonly TerminalDoor[],
 *   resolveObject?: (mappedinId: string) => Node|null|undefined,
 *   getDirections?: (from: Node, to: Node, options: {smoothing: boolean}) =>
 *     RoutableDirections|null|undefined|PromiseLike<RoutableDirections|null|undefined>,
 *   candidateToTarget?: boolean}} [options]
 */
export async function selectShortestRoutableDoor({target,doors=[],resolveObject,getDirections,candidateToTarget=true}={}) {
  if (!target || typeof resolveObject !== 'function' || typeof getDirections !== 'function') return null;
  const options={smoothing:false};
  let best=null;
  for (const door of doors) {
    const candidate=resolveObject(door.mappedinId);
    if (!candidate) continue;
    try {
      const route=await getDirections(candidateToTarget?candidate:target,candidateToTarget?target:candidate,options);
      if (!Array.isArray(route?.coordinates) || route.coordinates.length<2 ||
        !Number.isFinite(route.distance) || route.distance<0) continue;
      if (!best || route.distance<best.distanceMeters) {
        best={door,distanceMeters:route.distance,selectionMethod:'mappedin-route'};
      }
    } catch { /* Treat SDK routing errors for one door as unavailable. */ }
  }
  return best;
}

/**
 * Demo-only: when the AGATE departure-side door cannot reach arrivals, search
 * for a *routable* door on the 1F arrival level near the same gate position.
 * The physical transition from AGATE to this door is NOT mapped or verified.
 * @template {MappedRouteNode} Door
 * @param {{gate?: MappedRouteNode|null, belt?: MappedRouteNode|null, doors?: readonly Door[],
 *   arrivalFloorId?: string, maxGapMeters?: number,
 *   getDirections?: (from: Door, to: MappedRouteNode, options: {smoothing: boolean}) =>
 *     RoutableDirections|null|undefined|PromiseLike<RoutableDirections|null|undefined>}} [options]
 */
export async function selectArrivalMappedAnchor({gate,belt,doors=[],arrivalFloorId,
  getDirections,maxGapMeters=120}={}) {
  const gatePosition=coordinateOf(gate);
  if (!gatePosition || !belt || typeof getDirections!=='function' || !arrivalFloorId) return null;
  const candidates=doors.map(object=>{
    const position=coordinateOf(object);
    const floorId=object?.coordinate?.floorId || object?.center?.floorId || object?.anchor?.floorId ||
      object?.floorId || object?.floor?.id;
    return position && floorId===arrivalFloorId
      ? {object,distanceFromGateMeters:distanceMeters(gatePosition,position)} : null;
  }).filter(candidate=>candidate && candidate.distanceFromGateMeters<=maxGapMeters)
    .sort((a,b)=>a.distanceFromGateMeters-b.distanceFromGateMeters);
  for (const candidate of candidates) {
    try {
      const route=await getDirections(candidate.object,belt,{smoothing:false});
      if (Array.isArray(route?.coordinates) && route.coordinates.length>=2 &&
          Number.isFinite(route.distance) && route.distance>=0) {
        return {...candidate,selectionMethod:'approximate-arrival-access',routeDistanceMeters:route.distance};
      }
    } catch { /* An unconnected access candidate is skipped. */ }
  }
  return null;
}

/**
 * The Mappedin graph computes each leg. A plan does not imply operational clearance.
 * @template {object} Node
 * @param {{direction?: import('./fullJourneyRouting.js').JourneyDirection, entrance?: Node|null,
 *   checkin?: Node|null, gate?: Node|null, belt?: Node|null, exit?: Node|null, ground?: Node|null}} [options]
 */
export function buildFlightTerminalRoutePlan({direction,entrance,checkin,gate,belt,exit,ground=null}={}) {
  if (direction==='departure' && entrance && checkin && gate) {
    return {origin:entrance,destination:gate,stopovers:[checkin]};
  }
  if (direction==='arrival' && gate && belt && exit) {
    return {origin:gate,destination:ground || exit,stopovers:ground ? [belt,exit] : [belt]};
  }
  if (!['departure','arrival'].includes(direction)) throw new Error('UNKNOWN_DIRECTION');
  throw new Error('MISSING_ROUTE_POINTS');
}

/** Prevent old or partial generic-map results from being reported as the selected flight's route. */
export function isCurrentCompleteFlightRoute({route,plan,flightId}={}) {
  const idOf=object=>object?.id || object?.mappedinId;
  const context=route?.context;
  const expectedWaypoints=[plan?.origin,...(plan?.stopovers||[]),plan?.destination].map(idOf);
  if (!plan?.origin || !plan?.destination || !context || flightId==null ||
    String(context.flightContext?.FlightId ?? '')!==String(flightId) ||
    context.originEndpointId!==idOf(plan.origin) ||
    context.destinationEndpointId!==idOf(plan.destination) ||
    expectedWaypoints.some(id=>typeof id!=='string'||!id) ||
    !Array.isArray(route.waypointEndpointIds) ||
    route.waypointEndpointIds.length!==expectedWaypoints.length ||
    expectedWaypoints.some((id,index)=>route.waypointEndpointIds[index]!==id)) return false;
  const legs=route.legs;
  if (!Array.isArray(legs) || legs.length!==expectedWaypoints.length-1 ||
    !legs.every(leg=>Array.isArray(leg?.coordinates) && leg.coordinates.length>=2 &&
      leg.coordinates.every(p=>Number.isFinite(p?.latitude) && Number.isFinite(p?.longitude) &&
        typeof (p?.floorId || p?.floor?.id)==='string'))) return false;
  // Each consecutive leg must physically meet at its stopover, on the same floor.
  // Allow a small coordinate tolerance for the Mappedin routing graph.
  for(let i=1;i<legs.length;i++) {
    const end=legs[i-1].coordinates.at(-1);
    const start=legs[i].coordinates[0];
    if((end.floorId||end.floor?.id)!==(start.floorId||start.floor?.id) ||
      distanceMeters(end,start)>8) return false;
  }
  return true;
}
