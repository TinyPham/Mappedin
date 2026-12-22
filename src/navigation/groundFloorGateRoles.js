import { GROUND_FLOOR_ID } from '../config/selectableFloors.js';

/**
 * @typedef {{ArrDep?: string|null, TrafficClass?: string|null, Gate_MappedinID?: string|null}} GateFlight
 * @typedef {{mappedinId: string, floorId: string, gateNo: number}} NumberedGate
 * @typedef {{trafficClass: string, floorId: string, spaceIds: readonly string[],
 *   doorIds?: Readonly<Record<string, string|undefined>>}} ArrivalBusArea
 * @typedef {string|{id?: string|null, mappedinId?: string|null}} GateNode
 */

const idOf=node=>typeof node==='string'?node:node?.id||node?.mappedinId;
const numberedGroundGate=(id,gates,groundFloorId)=>gates.find(g=>g.mappedinId===id&&g.floorId===groundFloorId&&Number.isInteger(g.gateNo));

// Feed gate numbers remain unchanged. Only the named arrival areas can replace
// a GF departure door as the passenger entry of an arriving flight.
/** @param {{flight?: GateFlight|null, gates?: readonly NumberedGate[],
 *   busAreas?: readonly ArrivalBusArea[], groundFloorId?: string}} [options] */
export function flightGateTargetIds({flight,gates=[],busAreas=[],groundFloorId=GROUND_FLOOR_ID}={}){
 const id=flight?.Gate_MappedinID;
 if(!id)return [];
 if(flight.ArrDep==='A'&&numberedGroundGate(id,gates,groundFloorId)){
  return [...(busAreas.find(a=>a.trafficClass===flight.TrafficClass&&a.floorId===groundFloorId)?.spaceIds||[])];
 }
 if(flight.ArrDep==='D'&&busAreas.some(a=>a.spaceIds?.includes(id)||Object.values(a.doorIds||{}).includes(id)))return [];
 return [id];
}

/** @param {{flight?: GateFlight|null, nodes?: readonly (GateNode|null|undefined)[],
 *   gates?: readonly NumberedGate[], groundFloorId?: string}} [options] */
export function assertGroundGateFlightRole({flight,nodes=[],gates=[],groundFloorId=GROUND_FLOOR_ID}={}){
 if(flight?.ArrDep!=='A')return;
 if(nodes.some(node=>numberedGroundGate(idOf(node),gates,groundFloorId)))
  throw Object.assign(new Error('GROUND_GATE_DEPARTURE_ONLY'),{code:'GROUND_GATE_DEPARTURE_ONLY'});
}
