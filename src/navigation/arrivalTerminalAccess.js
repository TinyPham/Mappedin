import { GROUND_FLOOR_ID } from '../config/selectableFloors.js';
import {selectArrivalMappedAnchor} from './flightTerminalRouting.js';
import {normalizeJourneyCoordinate,journeyDistanceMeters} from './fullJourneyRouting.js';
import {resolveArrivalGateProjection} from './arrivalGateProjection.js';
const floorOf=o=>o?.coordinate?.floorId||o?.center?.floorId||o?.anchor?.floorId||o?.floorId||o?.floor?.id;
const fail=message=>{throw new Error(message);};
/** Draft T1 2.3.2/2.4.2: airbridge -> 1F; bus -> class-specific GF -> 1F.
 * Airbridge uses a confirmed 1F entry when configured, otherwise the gate's
 * exact horizontal projection. It never selects an unrelated nearby door.
 * Native graph and one-way controls remain authoritative. Bus fallback and
 * projected jetbridge mapping retain their explicit physical-verification status.
 * @param {{
 *   flight?: Pick<import('./groundFloorGateRoles.js').GateFlight, 'TrafficClass'>|null,
 *   gate?: import('./flightTerminalRouting.js').MappedRouteNode|null,
 *   belt?: import('./flightTerminalRouting.js').MappedRouteNode|null,
 *   mode?: string,
 *   busAreas?: readonly Pick<import('./groundFloorGateRoles.js').ArrivalBusArea, 'trafficClass'|'spaceIds'>[],
 *   resolveObject?: (id: string) => import('./flightTerminalRouting.js').MappedRouteNode|null|undefined,
 *   doors?: readonly import('./flightTerminalRouting.js').MappedRouteNode[],
 *   getDirections?: (from: import('./flightTerminalRouting.js').MappedRouteNode,
 *     to: import('./flightTerminalRouting.js').MappedRouteNode, options: {smoothing: boolean, accessible: boolean}) =>
 *     import('./flightTerminalRouting.js').RoutableDirections|null|undefined|
 *     PromiseLike<import('./flightTerminalRouting.js').RoutableDirections|null|undefined>,
 *   createCoordinate?: (point: import('./fullJourneyRouting.js').JourneyPoint) =>
 *     import('./fullJourneyRouting.js').JourneyPoint,
 *   groundFloorId?: string, arrivalFloorId?: string, maxGapMeters?: number, mobility?: string, signal?: AbortSignal
 * }} [options]
 */
export async function resolveArrivalTerminalAccess({flight,gate,belt,mode='unspecified',busAreas=[],
 resolveObject,doors=[],getDirections,groundFloorId=GROUND_FLOOR_ID,
 arrivalFloorId='m_41a38d6d0411d397',maxGapMeters=120,mobility='standard',signal,
 createCoordinate=point=>({...point})}={}){
 if(!['domestic','international'].includes(flight?.TrafficClass))fail('UNKNOWN_TRAFFIC');
 if(!['unspecified','airbridge','remote-bus'].includes(mode))fail('UNKNOWN_ARRIVAL_ACCESS');
 if(!gate||!belt||typeof getDirections!=='function')fail('MISSING_ROUTE_POINTS');
 signal?.throwIfAborted();
 const chosenMode=mode==='unspecified'?(floorOf(gate)===groundFloorId?'remote-bus':'airbridge'):mode;
 if(chosenMode==='airbridge'&&floorOf(gate)===groundFloorId)fail('ARRIVAL_GROUND_GATE_REQUIRES_BUS');
 const options={smoothing:false,accessible:mobility==='accessible'};
 const native=async(from,to)=>{
  signal?.throwIfAborted();
  const r=await getDirections(from,to,options);signal?.throwIfAborted();
  return Array.isArray(r?.coordinates)&&r.coordinates.length>=2&&Number.isFinite(r.distance)&&r.distance>=0&&
   r.coordinates.every(p=>[groundFloorId,arrivalFloorId].includes(p.floorId||p.floor?.id))?r:null;
 };
 const anchorNear=async reference=>selectArrivalMappedAnchor({gate:reference,belt,doors,arrivalFloorId,maxGapMeters,getDirections:native});
 if(chosenMode==='remote-bus'){
  const area=busAreas.find(a=>a.trafficClass===flight.TrafficClass),ids=area?.spaceIds||[];
  const entries=ids.map(id=>resolveObject?.(id)).filter(o=>o&&floorOf(o)===groundFloorId);
  if(!entries.length)fail('ARRIVAL_BUS_ENTRY_MISSING');
  for(const entry of entries){
   try{const r=await native(entry,belt);if(r)return {mode:chosenMode,entry,accessOrigin:entry,route:r,approximate:false,source:'t1-draft+mappedin-graph',inferred:mode==='unspecified'};}
   catch(e){signal?.throwIfAborted();}
  }
  for(const entry of entries){
   const anchor=await anchorNear(entry);signal?.throwIfAborted();
   if(anchor)return {mode:chosenMode,entry,accessOrigin:anchor.object,approximate:true,
    reason:'ARRIVAL_BUS_GRAPH_GAP',distanceFromEntryMeters:anchor.distanceFromGateMeters,source:'t1-draft+unverified-gf-1f-transfer',inferred:mode==='unspecified'};
  }
  fail('ARRIVAL_BUS_GRAPH_UNAVAILABLE');
 }
 if(floorOf(gate)===arrivalFloorId){
  try{const r=await native(gate,belt);if(r)return {mode:chosenMode,entry:gate,accessOrigin:gate,route:r,approximate:false,source:'mappedin-arrival-floor',inferred:mode==='unspecified'};}
  catch(e){signal?.throwIfAborted();}
 }
 const projected=resolveArrivalGateProjection(gate,{arrivalFloorId});
 if(!projected)fail('ARRIVAL_GATE_COORDINATE_REQUIRED');
 const entry=createCoordinate(projected.coordinate);
 if(!entry||entry.latitude!==projected.coordinate.latitude||entry.longitude!==projected.coordinate.longitude||floorOf(entry)!==arrivalFloorId)
  fail('ARRIVAL_GATE_PROJECTION_INVALID');
 Object.assign(entry,{id:`arrival-gate:${gate.id||gate.mappedinId}:${arrivalFloorId}`,name:gate.name||'Gate đến',
  arrivalGateProjection:projected.projection});
 let route;
 try{route=await native(entry,belt);}catch(e){signal?.throwIfAborted();}
 const first=normalizeJourneyCoordinate(route?.coordinates?.[0]);
 if(!first||first.floorId!==arrivalFloorId||journeyDistanceMeters(entry,first)>0.5)
  fail('ARRIVAL_PROJECTED_GATE_UNROUTABLE');
 return {mode:chosenMode,entry,accessOrigin:entry,route,approximate:true,
  reason:'ARRIVAL_AIRBRIDGE_PROJECTED_TO_1F',distanceFromEntryMeters:projected.projection.horizontalOffsetMeters,
  source:projected.projection.method==='user-confirmed-arrival-entry'?'user-confirmed-arrival-entry+mappedin-graph':
   'assigned-gate-horizontal-projection+mappedin-graph',inferred:mode==='unspecified'};
}
