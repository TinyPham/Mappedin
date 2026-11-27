import {
 prepareNavigationLeg,aggregateNavigationLegs,collapseInitialWalkingInstructionForDisplay,
 getInstructionDisplayDistance,
} from './navigationInstructionRules.js';
import {journeyDistanceMeters} from './fullJourneyRouting.js';

/** Group only physically joined indoor legs; never merge across real gaps. */
export function groupIndoorJourneyLegs(legs){
 const groups=[];
 for(const [legIndex,leg] of legs.entries()){
  const group=groups.at(-1),previous=group?.at(-1)?.leg;
  const end=previous?.coordinates?.at(-1),start=leg.coordinates?.[0];
  const floor=p=>p?.floorId||p?.floor?.id;
  if(leg.kind==='indoor'&&previous?.kind==='indoor'&&end&&start&&floor(end)&&
    floor(end)===floor(start)&&journeyDistanceMeters(end,start)<=1.5)group.push({leg,legIndex});
  else groups.push([{leg,legIndex}]);
 }
 return groups;
}

/** One departure and arrival per connected indoor run, with named stopovers.
 * Preserve leg indices for step selection and raw directions for SDK playback.
 */
export function prepareContinuousIndoorJourneyLegs(legs,keepInstruction){
 if(typeof keepInstruction!=='function')throw new TypeError('Indoor instruction predicate required');
 const result=legs.slice();
 for(const group of groupIndoorJourneyLegs(legs)){
  if(group[0].leg.kind!=='indoor')continue;
  const prepared=group.map(({leg,legIndex},index)=>{
   const directions=leg.directions;
   const value=prepareNavigationLeg(directions,{legIndex,routeDistance:directions.distance,pathCoordinates:directions.coordinates});
   // Simplification can fold the initial walk into departure. Preserve that
   // walk after a stop, while aggregation removes zero-distance restarts.
   if(index>0)value.legInstructions=value.legInstructions.map(instruction=>
    ['departure','start'].includes(instruction.action?.type)&&getInstructionDisplayDistance(instruction)>0
     ?{...instruction,action:{type:'continue'},instruction:''}:instruction);
   result[legIndex]={...leg,instructions:[]};
   return value;
  });
  const {uiDirections,legSpans}=aggregateNavigationLegs(prepared,{
   boundaryWaypointLabels:group.map(({leg})=>leg.to?.name||leg.to?.label||'Điểm dừng'),
  });
  for(const span of legSpans)for(let i=span.instructionStartIndex;i<=span.instructionEndIndex;i++){
   uiDirections.instructions[i]._journeyLegIndex=span.legIndex;
  }
  for(const instruction of collapseInitialWalkingInstructionForDisplay(uiDirections.instructions.filter(keepInstruction))){
   const legIndex=instruction._journeyLegIndex??group[0].legIndex;
   result[legIndex].instructions.push({...instruction,distanceFromPreviousMeters:getInstructionDisplayDistance(instruction)});
  }
 }
 return result;
}

/** Apply the existing indoor display pipeline to an indoor leg of a mixed trip.
 * The caller supplies the same post-aggregation predicate as its indoor UI.
 * Raw SDK directions stay intact for native Navigation drawing and playback.
 */
export function prepareIndoorJourneyInstructions(leg,keepInstruction){
 if(typeof keepInstruction!=='function')throw new TypeError('Indoor instruction predicate required');
 const directions=leg.directions;
 const prepared=prepareNavigationLeg(directions,{
  legIndex:0,routeDistance:directions.distance,pathCoordinates:directions.coordinates,
 });
 const {uiDirections}=aggregateNavigationLegs([prepared]);
 return collapseInitialWalkingInstructionForDisplay(uiDirections.instructions.filter(keepInstruction))
  .map(instruction=>({...instruction,distanceFromPreviousMeters:getInstructionDisplayDistance(instruction)}));
}
