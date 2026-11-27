import {createArrivalAirOrigin,splitAntimeridian} from './arrivalFlightJourney.js';
import {normalizeJourneyCoordinate,journeyDistanceMeters} from './fullJourneyRouting.js';
const positive=n=>Number.isFinite(n)&&n>=0;
const sum=(legs,key)=>legs.reduce((n,l)=>n+(positive(l[key])?l[key]:0),0);
const floorOf=o=>o?.coordinate?.floorId||o?.center?.floorId||o?.anchor?.floorId||o?.floorId||o?.floor?.id;
const geographic=value=>{
 const p=normalizeJourneyCoordinate(value);if(!p)throw Error('INVALID_AIR_PATH_COORDINATE');
 return {latitude:p.latitude,longitude:p.longitude};
};
const time=value=>typeof value==='number'?(value>1e12?value:value*1000):typeof value==='string'?Date.parse(value):NaN;
const gap=(from,to,reason='AIR_ROUTE_DATA_UNAVAILABLE')=>({kind:'gap',reason,coordinates:[from,to],
 distanceMeters:0,durationSeconds:null,gapMeters:journeyDistanceMeters(from,to),renderable:false,instructions:[]});
/** Only provider/catalog segments are renderable. Unknown space between them
 * remains a gap; the airport itself is never used to invent an airway/track.
 */
export function composeSourcedArrivalFlightJourney({flight,origin,flightPath,groundJourney,gate}={}){
 const expected=createArrivalAirOrigin(flight);
 if(!origin||origin.id!==expected.id||origin.latitude!==expected.latitude||origin.longitude!==expected.longitude)throw Error('ARRIVAL_AIR_ORIGIN_MISMATCH');
 const ground=groundJourney?.legs;
 if(!Array.isArray(ground)||!ground.length)throw Error('INVALID_ARRIVAL_GROUND_JOURNEY');
 const gateCoordinate={...geographic(gate.coordinate||gate.center||gate.anchor||gate),floorId:floorOf(gate)};
 if(!gateCoordinate.floorId)throw Error('INVALID_ARRIVAL_GATE');
 const prefix=[],start=geographic(origin);
 let previous=start,seenAirSegments=0;
 const segments=['available','partial'].includes(flightPath?.status)?flightPath.segments||[]:[];
 for(const segment of segments){
  if(!Array.isArray(segment.coordinates)||segment.coordinates.length<1)continue;
  const coordinates=segment.coordinates.map(p=>({...geographic(p),...(p.timestamp!=null?{timestamp:p.timestamp}:{}),
   ...(Number.isFinite(p.altitudeMeters)?{altitudeMeters:p.altitudeMeters}:{})}));
  if(journeyDistanceMeters(previous,coordinates[0])>8||seenAirSegments>0&&flightPath.geometryKind==='observed-track')prefix.push(gap(previous,coordinates[0]));
  const distances=coordinates.slice(1).map((p,i)=>journeyDistanceMeters(coordinates[i],p));
  const elapsed=coordinates.slice(1).map((p,i)=>(time(p.timestamp)-time(coordinates[i].timestamp))/1000);
  const observed=flightPath.geometryKind==='observed-track'&&!segment.estimated;
  const providerEstimate=flightPath.geometryKind==='observed-track'&&Boolean(segment.estimated);
  const recordedTiming=observed&&elapsed.every(positive)&&elapsed.some(s=>s>0);
  const distanceMeters=distances.reduce((n,x)=>n+x,0);
  const durationSeconds=recordedTiming?elapsed.reduce((n,x)=>n+x,0):Math.ceil(distanceMeters/230);
  const text=observed?'Quỹ đạo được ghi nhận bởi Flightradar24':providerEstimate?
   'Vị trí ước tính của nhà cung cấp':'Mô phỏng theo mạng đường bay công bố · phương án tham chiếu';
  prefix.push({kind:'air',travelMode:'airplane',coordinates,geometrySegments:splitAntimeridian(coordinates,{projected:true}),
   distanceMeters,durationSeconds,durationEstimated:!recordedTiming,
   durationSource:recordedTiming?'provider-track-timestamps':'simulation-air-speed',
   ...(recordedTiming?{segmentDurationsSeconds:elapsed}:{simulationAirSpeedMps:230}),
   simulated:!observed,estimated:Boolean(segment.estimated),
   geometrySource:observed?'provider-observed-track':providerEstimate?'provider-estimated-track':'published-network-reference',
   provenance:{...flightPath.provenance,segment:segment.provenance},instructions:[{text:`${text}${segment.name?` · ${segment.name}`:''}`,point:coordinates[0]},
    ...(flightPath.geometryKind==='published-reference'&&segment.waypointIds?.length===coordinates.length?
      coordinates.slice(1).map((point,i)=>({text:`Qua ${segment.waypointIds[i+1]}${segment.airwayId?` · Đường hàng không ${segment.airwayId}`:''}`,point})):[])]});
  previous=coordinates.at(-1);
  seenAirSegments++;
 }
 const reference=flightPath?.provenance?.airportReference;
 const airBoundary=reference?.airportCode==='LTH'&&reference.usage==='gap-boundary-only'
  ?geographic(reference):geographic(gateCoordinate);
 if(!prefix.length)prefix.push(gap(start,airBoundary));
 else if(flightPath.status!=='available'&&journeyDistanceMeters(previous,airBoundary)>8)
  prefix.push(gap(previous,airBoundary));
 prefix.push(gap(prefix.at(-1).coordinates.at(-1),gateCoordinate,'AIR_ARRIVAL_ACCESS'));
 const groundStart=ground[0].coordinates?.[0];
 if(!groundStart)throw Error('INVALID_ARRIVAL_GROUND_JOURNEY');
 if(groundStart.floorId!==gateCoordinate.floorId||journeyDistanceMeters(groundStart,gateCoordinate)>8)
  prefix.push(gap(gateCoordinate,groundStart,'AIR_ARRIVAL_ACCESS'));
 const legs=[...prefix,...ground],gaps=legs.filter(l=>l.kind==='gap'),air=prefix.filter(l=>l.kind==='air');
 const coordinates=[];
 for(const leg of prefix){
  if(leg.kind==='gap')coordinates.push(leg.coordinates[0],null,leg.coordinates.at(-1));
  else coordinates.push(...leg.coordinates);
 }
 coordinates.push(...(groundJourney.coordinates||ground.flatMap(l=>l.coordinates)));
 const knownGround=positive(groundJourney.knownDurationSeconds)?groundJourney.knownDurationSeconds:sum(ground,'durationSeconds');
 const knownDistanceMeters=sum(air,'distanceMeters')+(positive(groundJourney.totalDistanceMeters)?groundJourney.totalDistanceMeters:sum(ground,'distanceMeters'));
 const hasUnknownDistance=flightPath?.status!=='available'||Boolean(groundJourney.hasUnknownDistance)||gaps.length>0;
 return {...groundJourney,legs,coordinates,gaps,groundJourney,groundOrigin:groundJourney.origin||ground[0].from,
  origin,gate,flightPath,hasAir:true,hasOutdoor:true,connected:false,hasUnroutedGaps:true,
  hasUnknownDuration:true,hasUnknownDistance,
  totalDistanceMeters:hasUnknownDistance?null:knownDistanceMeters,knownDistanceMeters,
  totalDurationSeconds:null,knownDurationSeconds:sum(air,'durationSeconds')+knownGround,
  hasEstimatedDuration:air.some(l=>l.durationEstimated)||groundJourney.hasEstimatedDuration,
  estimatedDurationSeconds:sum(air.filter(l=>l.durationEstimated),'durationSeconds')+(groundJourney.estimatedDurationSeconds||0),
  endpointMarkers:[{role:'air-origin',node:origin,coordinate:start},{role:'arrival-gate',node:gate,coordinate:gateCoordinate},...(groundJourney.endpointMarkers||[])],
  trafficSegments:(groundJourney.trafficSegments||[]).map(s=>({...s,legIndex:s.legIndex+prefix.length}))};
}
