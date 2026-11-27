import config from '../config/arrivalAirSimulation.json' with {type:'json'};
import {createArrivalAirOrigin,sphericalInterpolator} from './arrivalFlightJourney.js';
import {composeSourcedArrivalFlightJourney} from './sourcedArrivalFlightJourney.js';
import {normalizeJourneyCoordinate,journeyDistanceMeters} from './fullJourneyRouting.js';

const geo=value=>{const p=normalizeJourneyCoordinate(value);if(!p)throw Error('INVALID_AIR_PATH_COORDINATE');return {latitude:p.latitude,longitude:p.longitude};};
const sum=(legs,key)=>legs.reduce((n,l)=>n+(Number.isFinite(l[key])?l[key]:0),0);
const positive=n=>Number.isFinite(n)&&n>0;
const RAD=Math.PI/180;

const dot3=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
const length3=v=>Math.hypot(v[0],v[1],v[2]);
const unit3=v=>{const length=length3(v);return length>1e-12?v.map(x=>x/length):null;};
const vector3=p=>{
 const lat=p.latitude*RAD,lon=p.longitude*RAD,cos=Math.cos(lat);
 return [cos*Math.cos(lon),cos*Math.sin(lon),Math.sin(lat)];
};
const geographic3=v=>{
 const n=unit3(v);if(!n)return null;
 return {latitude:Math.atan2(n[2],Math.hypot(n[0],n[1]))/RAD,longitude:Math.atan2(n[1],n[0])/RAD};
};
const tangentToward=(at,to)=>unit3(to.map((value,index)=>value-dot3(at,to)*at[index]));
const tangentFrom=(from,at)=>unit3(at.map((value,index)=>dot3(from,at)*value-from[index]));
const angleBetween3=(a,b)=>{
 if(!a||!b)return 0;
 return Math.acos(Math.max(-1,Math.min(1,dot3(a,b))))/RAD;
};

function pruneBoundaryBacktracking(anchors,referenceCount){
 const result=[...anchors],omittedBoundaryReferenceVertices=[];
 let remainingReferences=referenceCount;
 const maxConnectorMeters=Number(config.boundaryReferenceCullMeters)||5000;
 const maxLegRatio=Number(config.boundaryReferenceLegRatio)||.2;
 const minTurnDegrees=Number(config.boundaryReferenceTurnDegrees)||120;
 const shouldOmit=(previous,current,next,connectorMeters,adjacentMeters)=>{
  if(connectorMeters>maxConnectorMeters||connectorMeters>adjacentMeters*maxLegRatio)return false;
  const at=vector3(current),incoming=tangentFrom(vector3(previous),at),outgoing=tangentToward(at,vector3(next));
  return angleBetween3(incoming,outgoing)>=minTurnDegrees;
 };
 if(remainingReferences>0&&result.length>=3){
  const connectorMeters=journeyDistanceMeters(result[0],result[1]);
  const adjacentMeters=journeyDistanceMeters(result[1],result[2]);
  if(shouldOmit(result[0],result[1],result[2],connectorMeters,adjacentMeters)){
   omittedBoundaryReferenceVertices.push(result[1]);result.splice(1,1);remainingReferences--;
  }
 }
 if(remainingReferences>0&&result.length>=3){
  const index=result.length-2,connectorMeters=journeyDistanceMeters(result[index],result[index+1]);
  const adjacentMeters=journeyDistanceMeters(result[index-1],result[index]);
  if(shouldOmit(result[index-1],result[index],result[index+1],connectorMeters,adjacentMeters)){
   omittedBoundaryReferenceVertices.push(result[index]);result.splice(index,1);
  }
 }
 return {anchors:result,omittedBoundaryReferenceVertices};
}

/** Build a display-only C1 spherical spline through every supplied anchor.
 * Exact published reference vertices remain on the route, while both adjacent
 * segments share one tangent at each vertex so camera rotation cannot reveal
 * the old great-circle corner.
 */
function smoothSphericalRouteInterpolator(anchors){
 if(anchors.length<3)return anchors.slice(1).map((to,index)=>sphericalInterpolator(anchors[index],to));
 const vectors=anchors.map(vector3),directions=vectors.map((current,index)=>{
  if(index===0)return tangentToward(current,vectors[1]);
  if(index===vectors.length-1)return tangentFrom(vectors[index-1],current);
  const incoming=tangentFrom(vectors[index-1],current),outgoing=tangentToward(current,vectors[index+1]);
  if(!incoming)return outgoing;if(!outgoing)return incoming;
  return unit3(incoming.map((value,axis)=>value+outgoing[axis]))||outgoing;
 });
 return vectors.slice(1).map((right,index)=>{
  const left=vectors[index],leftAnchor=anchors[index],rightAnchor=anchors[index+1];
  const angle=Math.acos(Math.max(-1,Math.min(1,dot3(left,right))));
  const leftTangent=directions[index],rightTangent=directions[index+1];
  if(!leftTangent||!rightTangent||angle<1e-10)return sphericalInterpolator(leftAnchor,rightAnchor);
  return fraction=>{
   if(fraction<=0)return {...leftAnchor};if(fraction>=1)return {...rightAnchor};
   const t=fraction,t2=t*t,t3=t2*t;
   const h00=2*t3-3*t2+1,h10=t3-2*t2+t,h01=-2*t3+3*t2,h11=t3-t2;
   const raw=left.map((value,axis)=>h00*value+h10*angle*leftTangent[axis]+h01*right[axis]+h11*angle*rightTangent[axis]);
   return geographic3(raw)||sphericalInterpolator(leftAnchor,rightAnchor)(fraction);
  };
 });
}

function blockTimeProfile(distanceMeters){
 const profiles=Array.isArray(config.blockTimeProfiles)?config.blockTimeProfiles:[];
 return profiles.find(profile=>positive(profile?.cruiseSpeedMps)&&positive(profile?.fixedMinutes)&&
  (profile.maxDistanceMeters==null||distanceMeters<=profile.maxDistanceMeters))||
  {cruiseSpeedMps:config.simulationCruiseSpeedMps,fixedMinutes:config.estimatedBlockMinutes};
}
/** Illustrative airport links are authorized only in simulation mode. The arch
 * adds display height, never invented lateral fixes or claimed cleared airways.
 * Native indoor legs and any real ground gaps remain unchanged.
 */
export function composeSimulatedArrivalFlightJourney(options={}){
 if(config.mode==='sourced-only'||options.flightPath?.geometryKind==='observed-track'&&
   ['available','partial'].includes(options.flightPath?.status))return composeSourcedArrivalFlightJourney(options);
 const {flight,origin,gate,groundJourney,flightPath}=options,expected=createArrivalAirOrigin(flight);
 if(!origin||origin.id!==expected.id||origin.latitude!==expected.latitude||origin.longitude!==expected.longitude)throw Error('ARRIVAL_AIR_ORIGIN_MISMATCH');
 const gateCoordinate=normalizeJourneyCoordinate(gate?.coordinate||gate?.center||gate?.anchor||gate);
 if(!gateCoordinate?.floorId)throw Error('INVALID_ARRIVAL_GATE');
 const ground=groundJourney?.legs;
 if(!ground?.length||!ground[0].coordinates?.length)throw Error('INVALID_ARRIVAL_GROUND_JOURNEY');
 const references=config.usePublishedReferences&&['partial','available'].includes(flightPath?.status)&&flightPath.geometryKind==='published-reference'
  ?(flightPath.segments||[]).flatMap(s=>s.coordinates||[]).map(geo):[];
 const hasReferences=references.length>0;
 const rawAnchors=[geo(origin),...references,geo(gateCoordinate)].filter((p,i,a)=>i===0||journeyDistanceMeters(p,a[i-1])>.001);
 if(rawAnchors.length<2)rawAnchors.push(geo(gateCoordinate));
 const {anchors,omittedBoundaryReferenceVertices}=pruneBoundaryBacktracking(rawAnchors,references.length);
 const distances=anchors.slice(1).map((p,i)=>journeyDistanceMeters(anchors[i],p)),distanceMeters=sum(distances.map(distanceMeters=>({distanceMeters})),'distanceMeters');
 const interpolators=smoothSphericalRouteInterpolator(anchors);
 const height=Math.min(config.maxVisualHeightMeters,distanceMeters*config.visualHeightRatio),coordinates=[];
 const routeMinIntervals=hasReferences?Math.max(config.minIntervals,Number(config.networkMinIntervals)||config.minIntervals):config.minIntervals;
 let traveled=0;
 for(let i=1;i<anchors.length;i++){
  const length=distances[i-1],interpolate=interpolators[i-1];
  const minimumSegmentIntervals=anchors.length>2?Math.max(1,Number(config.minIntervalsPerSegment)||1):1;
  const intervals=Math.max(minimumSegmentIntervals,Math.min(config.maxIntervals,
   Math.ceil(Math.max(length/config.maxIntervalMeters,routeMinIntervals*(distanceMeters?length/distanceMeters:1)))));
  for(let j=i===1?0:1;j<=intervals;j++){
   const progress=distanceMeters?(traveled+length*j/intervals)/distanceMeters:j/intervals;
   coordinates.push({...interpolate(j/intervals),visualAltitudeMeters:Math.sin(Math.PI*progress)*height,airDisplayFloorId:gateCoordinate.floorId});
  }
  traveled+=length;
 }
 coordinates[0].visualAltitudeMeters=0;coordinates.at(-1).visualAltitudeMeters=0;
 // Prefer provider block time when the selected source supplies one. Otherwise
 // use a distance-banded fallback: short sectors have lower effective cruise
 // speed while long sectors approach normal jet cruise speed. This prevents the
 // old short-haul 190 m/s calibration from inflating long-haul journeys.
 const estimatedDistanceMeters=distanceMeters*(hasReferences?1:config.unsourcedDistanceFactor);
 const profile=blockTimeProfile(estimatedDistanceMeters);
 const providerDuration=['available','partial'].includes(flightPath?.status)&&positive(flightPath?.durationSeconds)
  ?Math.ceil(flightPath.durationSeconds):null;
 const durationSeconds=providerDuration??Math.ceil(profile.fixedMinutes*60+estimatedDistanceMeters/profile.cruiseSpeedMps);
 const durationEstimated=providerDuration===null;
 const start=anchors[0],end=anchors.at(-1),rad=Math.PI/180,delta=(end.longitude-start.longitude)*rad;
 const bearing=Math.atan2(Math.sin(delta)*Math.cos(end.latitude*rad),
  Math.cos(start.latitude*rad)*Math.sin(end.latitude*rad)-Math.sin(start.latitude*rad)*Math.cos(end.latitude*rad)*Math.cos(delta))/rad;
 const air={kind:'air',travelMode:'airplane',from:origin,to:gateCoordinate,coordinates,distanceMeters,durationSeconds,
  simulated:true,operationallyVerified:false,visualArc:true,visualCameraBearing:(bearing-90+360)%360,durationEstimated,
  durationSource:providerDuration===null?'simulation-block-time':'provider-block-time',
  estimatedBlockMinutes:profile.fixedMinutes,simulationCruiseSpeedMps:profile.cruiseSpeedMps,
  simulationAirSpeedMps:profile.cruiseSpeedMps,
  geometrySource:hasReferences?'network-guided-display-simulation':'geodesic-display-simulation',
  provenance:{reference:hasReferences?flightPath.provenance:null,sources:config.sources,
   simulatedAirportConnections:true,visualHeightOnly:true,notamValidated:false,airspaceClearanceValidated:false,
   ...(omittedBoundaryReferenceVertices.length?{omittedBoundaryReferenceVertices}:{})},
  instructions:[{text:hasReferences?'Mô phỏng tham khảo các điểm mạng đường bay công bố; các đoạn nối sân bay và gate là minh họa.':'Mô phỏng cung địa lý sân bay đi → gate đến; chưa có dữ liệu mạng bay cho chặng này.',point:coordinates[0]},
   {text:'Vòm cong là hiệu ứng hiển thị; không phải quỹ đạo, độ cao bay, đường hạ cánh hoặc đường lăn khai thác.',point:coordinates.at(-1)}]};
 const groundStart=ground[0].coordinates[0],handoff=journeyDistanceMeters(gateCoordinate,groundStart)>.5||groundStart.floorId!==gateCoordinate.floorId
  ?[{kind:'gap',reason:'AIR_ARRIVAL_ACCESS',coordinates:[gateCoordinate,groundStart],distanceMeters:0,durationSeconds:null,
     gapMeters:journeyDistanceMeters(gateCoordinate,groundStart),renderable:false,instructions:[]}]:[];
 const legs=[air,...handoff,...ground],gaps=legs.filter(l=>l.kind==='gap');
 const unknown=Boolean(groundJourney.hasUnknownDuration)||groundJourney.totalDurationSeconds===null||gaps.length>0;
 const hasUnknownDistance=gaps.length>0||Boolean(groundJourney.hasUnknownDistance)||groundJourney.totalDistanceMeters===null;
 const groundDuration=groundJourney.knownDurationSeconds??groundJourney.totalDurationSeconds??sum(ground,'durationSeconds');
 const knownDurationSeconds=durationSeconds+groundDuration,knownDistanceMeters=distanceMeters+(groundJourney.totalDistanceMeters??sum(ground,'distanceMeters'));
 return {...groundJourney,legs,coordinates:[...coordinates,...handoff.flatMap(l=>[l.coordinates[0],null,l.coordinates[1]]),...(groundJourney.coordinates||ground.flatMap(l=>l.coordinates))],
  gaps,groundJourney,groundOrigin:groundJourney.origin||ground[0].from,origin,gate,flightPath,hasAir:true,hasOutdoor:true,simulated:true,
  connected:!gaps.length&&groundJourney.connected!==false,hasUnroutedGaps:gaps.length>0||Boolean(groundJourney.hasUnroutedGaps),hasUnknownDuration:unknown,hasEstimatedDuration:true,
  hasUnknownDistance,knownDistanceMeters,
  totalDistanceMeters:hasUnknownDistance?null:knownDistanceMeters,
  totalDurationSeconds:unknown?null:knownDurationSeconds,knownDurationSeconds,
  estimatedDurationSeconds:durationSeconds+(groundJourney.estimatedDurationSeconds||0),
  endpointMarkers:[{role:'air-origin',node:origin,coordinate:geo(origin)},{role:'arrival-gate',node:gate,coordinate:gateCoordinate},...(groundJourney.endpointMarkers||[])],
  trafficSegments:(groundJourney.trafficSegments||[]).map(s=>({...s,legIndex:s.legIndex+1+handoff.length}))};
}
