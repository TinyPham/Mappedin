import {resolveWayfindingRouteTargets,resolveWayfindingRouteTarget} from './wayfindingRouteTargets.js';
import {isOutdoorJourneyNode} from './unifiedJourneyRouting.js';

/** Resolve each indoor waypoint once, so arriving and leaving use the same
 * physical entrance/edge. Keep original journey nodes and SDK Directions intact.
 * Handoff doors discovered later still use the resolved adjacent waypoint.
 */
export function createContinuousIndoorRouter({nodes,getDirections,routeTargetOptions}={}){
 const targets=new Map();
 let run=[];
 const resolve=()=>{
  if(run.length===1)targets.set(run[0],resolveWayfindingRouteTarget(run[0],null,routeTargetOptions));
  for(const leg of resolveWayfindingRouteTargets(run,routeTargetOptions)){
   targets.set(leg.origin,leg.routeOrigin);targets.set(leg.destination,leg.routeDestination);
  }
  run=[];
 };
 for(const node of nodes||[]){if(isOutdoorJourneyNode(node))resolve();else run.push(node);}
 resolve();
 return (from,to)=>getDirections(targets.get(from)||from,targets.get(to)||to);
}
