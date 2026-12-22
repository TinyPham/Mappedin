import { GROUND_FLOOR_ID } from '../config/selectableFloors.js';
import configured from '../config/arrivalGateEntries.json' with {type:'json'};
import {normalizeJourneyCoordinate,journeyDistanceMeters} from './fullJourneyRouting.js';

/** A user-confirmed 1F entry takes precedence over the departure door center.
 * Other gates keep their exact vertical projection; no nearby point is guessed.
 */
export function resolveArrivalGateProjection(gate,{arrivalFloorId=configured.arrivalFloorId,entries=configured.entries}={}){
 const position=[gate?.coordinate,gate?.center,gate?.anchor,gate].map(normalizeJourneyCoordinate).find(Boolean);
 if(!position||!arrivalFloorId)return null;
 // Ground-floor gates must use their actual named bus-arrivals entry;
 // projecting a numbered departure door upstairs would erase its DGATE role.
 if(position.floorId===GROUND_FLOOR_ID)return null;
 const id=gate?.id||gate?.mappedinId;
 const entry=entries?.[id];
 const target=entry?normalizeJourneyCoordinate(entry):{...position,floorId:arrivalFloorId};
 if(!target||target.floorId!==arrivalFloorId)return null;
 const horizontalOffsetMeters=journeyDistanceMeters(position,target);
 if(entry&&horizontalOffsetMeters>10)return null;
 return {coordinate:{latitude:target.latitude,longitude:target.longitude,floorId:arrivalFloorId,verticalOffset:0},
  projection:{sourceMappedinId:id,sourceFloorId:position.floorId,targetFloorId:arrivalFloorId,
   method:entry?'user-confirmed-arrival-entry':'same-horizontal-coordinate',mappingVerified:false,
   horizontalOffsetMeters,...(entry?{source:entry.source,sourceUrl:entry.sourceUrl}:{})}};
}

/** A gate paired with a baggage belt represents an arrival corridor. Generic
 * departure journeys without a belt keep their original SDK endpoints.
 */
export function projectArrivalWayfindingNodes(nodes,{gates=[],belts=[],createCoordinate=p=>({...p}),
 departureFloorId=configured.departureFloorId}={}){
 const idOf=o=>o?.id||o?.mappedinId;
 if(!nodes.some(node=>node?.kind!=='outdoor'&&belts.some(b=>b.mappedinId===idOf(node))))return nodes;
 return nodes.map(node=>{
  if(!node||node.kind==='outdoor'||node.arrivalGateProjection)return node;
  const gate=gates.find(g=>g.mappedinId===idOf(node));
  const source=[node.coordinate,node.center,node.anchor,node].map(normalizeJourneyCoordinate).find(Boolean);
  if(!gate||source?.floorId!==departureFloorId)return node;
  const resolved=resolveArrivalGateProjection(node);
  if(!resolved)throw Object.assign(Error('ARRIVAL_GATE_PROJECTION_INVALID'),{code:'ARRIVAL_GATE_PROJECTION_INVALID'});
  const entry=createCoordinate(resolved.coordinate);
  return Object.assign(entry,{id:`arrival-gate:${idOf(node)}:${resolved.coordinate.floorId}`,
   name:`Gate đến ${gate.gateNo} · Tầng 1`,arrivalGateProjection:resolved.projection});
 });
}
