const GF='m_dae8f26a40f6017f';
const idOf=node=>typeof node==='string'?node:node?.id||node?.mappedinId;
const numberedGroundGate=(id,gates,groundFloorId)=>gates.find(g=>g.mappedinId===id&&g.floorId===groundFloorId&&Number.isInteger(g.gateNo));

// Feed gate numbers remain unchanged. Only the named arrival areas can replace
// a GF departure door as the passenger entry of an arriving flight.
export function flightGateTargetIds({flight,gates=[],busAreas=[],groundFloorId=GF}={}){
 const id=flight?.Gate_MappedinID;
 if(!id)return [];
 if(flight.ArrDep==='A'&&numberedGroundGate(id,gates,groundFloorId)){
  return [...(busAreas.find(a=>a.trafficClass===flight.TrafficClass&&a.floorId===groundFloorId)?.spaceIds||[])];
 }
 if(flight.ArrDep==='D'&&busAreas.some(a=>a.spaceIds?.includes(id)||Object.values(a.doorIds||{}).includes(id)))return [];
 return [id];
}

export function assertGroundGateFlightRole({flight,nodes=[],gates=[],groundFloorId=GF}={}){
 if(flight?.ArrDep!=='A')return;
 if(nodes.some(node=>numberedGroundGate(idOf(node),gates,groundFloorId)))
  throw Object.assign(new Error('GROUND_GATE_DEPARTURE_ONLY'),{code:'GROUND_GATE_DEPARTURE_ONLY'});
}
