// Draw the illustrative flight in screen space. Distant 3D projections can
// fold at the horizon. Rebuild a true circular arc from the ground anchors
// for each camera pose so perspective cannot introduce loops or angular joins.
const activeArcs=new WeakMap();
const finite=p=>Number.isFinite(p?.x)&&Number.isFinite(p?.y);
const clamp=n=>Math.max(0,Math.min(1,n));
const lerp=(a,b,t)=>a+(b-a)*t;
const radians=Math.PI/180;
const smoothstep=t=>t*t*(3-2*t);
function distance(a,b){
 const lat=(b.latitude-a.latitude)*radians,lon=(b.longitude-a.longitude)*radians;
 const h=Math.sin(lat/2)**2+Math.cos(a.latitude*radians)*Math.cos(b.latitude*radians)*Math.sin(lon/2)**2;
 return 12742000*Math.asin(Math.min(1,Math.sqrt(h)));
}

export function createSimulatedFlightScreenArc(mapView,coordinates){
 const cumulative=[0];
 for(let i=1;i<coordinates.length;i++)cumulative.push(cumulative[i-1]+distance(coordinates[i-1],coordinates[i]));
 const total=cumulative.at(-1)||1;
 const fractions=cumulative.map(n=>n/total);
 const floorId=coordinates[0]?.airDisplayFloorId;
 const ground=p=>{
  // The airport dots are GeoJSON circles on the outdoor Mapbox map. Its
  // projection is the visible pixel anchor; SDK floor projection may differ
  // vertically even for the same latitude/longitude (especially at pitch).
  try{
   const projected=mapView.Outdoor?.map?.project?.([p.longitude,p.latitude]);
   if(finite(projected))return {x:projected.x,y:projected.y};
  }catch{}
  try{return mapView.getScreenCoordinateFromCoordinate(mapView.createCoordinate({
   latitude:p.latitude,longitude:p.longitude,verticalOffset:0,
   ...(p.airDisplayFloorId||floorId?{floorId:p.airDisplayFloorId||floorId}:{})
  }));}catch{return null;}
 };
 function closestProgress(p){
  let best=Infinity,progress=0;
  if(!Number.isFinite(p?.latitude)||!Number.isFinite(p?.longitude))return 0;
  for(let i=1;i<coordinates.length;i++){
   const a=coordinates[i-1],b=coordinates[i];
   const cos=Math.cos(p.latitude*radians);
   const dx=(b.longitude-a.longitude)*cos,dy=b.latitude-a.latitude;
   const px=(p.longitude-a.longitude)*cos,py=p.latitude-a.latitude;
   const portion=clamp((px*dx+py*dy)/(dx*dx+dy*dy||1));
   const delta=(px-portion*dx)**2+(py-portion*dy)**2;
   if(delta<best){best=delta;progress=lerp(fractions[i-1],fractions[i],portion);}
  }
  return progress;
 }
 function coordinateAt(t){
  const target=clamp(t);
  let low=0,high=fractions.length-1;
  while(low+1<high){const mid=(low+high)>>1;if(fractions[mid]<target)low=mid;else high=mid;}
  const portion=clamp((target-fractions[low])/(fractions[high]-fractions[low]||1));
  return {latitude:lerp(coordinates[low].latitude,coordinates[high].latitude,portion),
   longitude:lerp(coordinates[low].longitude,coordinates[high].longitude,portion),
   airDisplayFloorId:coordinates[low].airDisplayFloorId||floorId};
 }
 function snapshot(viewport){
  const first=ground(coordinates[0]),last=ground(coordinates.at(-1));
  if(!finite(last))return {project:()=>null,at:()=>null,blend:0};
  const size=Math.max(viewport?.width||0,viewport?.height||0);
  const origin=coordinates[0],destination=coordinates.at(-1);
  const straightDistance=distance(origin,destination);
  let localVector=null;
  if(straightDistance>1){
   // Estimate the tangent at the ARRIVAL using small geographic probes. Unlike
   // a projection of the remote departure, these never cross the camera horizon.
   // The first probe with a resolvable, bounded screen displacement is used.
   const longitudeDelta=((origin.longitude-destination.longitude+540)%360)-180;
   for(const meters of [1,5,20,100,500,2000]){
    const fraction=Math.min(.25,meters/straightDistance);
    const probe=ground({latitude:destination.latitude+(origin.latitude-destination.latitude)*fraction,
     longitude:destination.longitude+longitudeDelta*fraction,airDisplayFloorId:floorId});
    if(!finite(probe))continue;
    const delta={x:probe.x-last.x,y:probe.y-last.y};
    const length=Math.hypot(delta.x,delta.y);
    if(length<.25||size&&length>size*.4)continue;
    localVector={x:delta.x/fraction,y:delta.y/fraction};
    break;
   }
  }
  const projectedVector=finite(first)?{x:first.x-last.x,y:first.y-last.y}:null;
  const projectedSpan=projectedVector?Math.hypot(projectedVector.x,projectedVector.y):0;
  const localSpan=localVector?Math.hypot(localVector.x,localVector.y):0;
  // When the real departure airport is on screen, the visible pin is the
  // authoritative start of the arc, even if the near-arrival perspective
  // tangent grows much faster than the whole projected flight chord.
  const visibleDeparture=finite(first)&&viewport?.width>0&&viewport?.height>0&&
   first.x>=0&&first.x<=viewport.width&&first.y>=0&&first.y<=viewport.height;
  // At a country-level overview use the two actual on-screen airport anchors.
  // On close views, extrapolate only the stable arrival tangent; this removes
  // any camera-horizon folds while keeping the gate exactly at its real pixel.
  const localWeight=localVector&&size?smoothstep(clamp((localSpan/size-1.5)/1.5)):0;
  const unreliableDeparture=!visibleDeparture&&(!projectedVector||size&&projectedSpan>size*12);
  const blend=visibleDeparture?0:unreliableDeparture?1:localWeight;
  const vector=localVector&&(unreliableDeparture||blend>0)?{
   x:lerp(projectedVector?.x??localVector.x,localVector.x,blend),
   y:lerp(projectedVector?.y??localVector.y,localVector.y,blend)
  }:projectedVector||localVector;
  const span=vector?Math.hypot(vector.x,vector.y):0;
  if(!(span>1e-8)||!Number.isFinite(span))return {project:()=>last,at:()=>last,blend};
  // The reference views use a large skyward dome for horizontal routes and a
  // restrained sideways bow for steeply vertical routes. As the camera turns,
  // change only the sagitta of the circular arc, never its curvature profile.
  const eastward=((destination.longitude-origin.longitude+540)%360)-180;
  const side=(Math.abs(eastward)>1e-8?eastward:destination.latitude-origin.latitude)>=0?-1:1;
  const normal={x:side*vector.y/span,y:-side*vector.x/span};
  const start={x:last.x+vector.x,y:last.y+vector.y};
  // Use the vertical direction as well as orientation to temper the lateral
  // component. A wide sweep in descending views displaced the entire line
  // much farther left than the annotated guide.
  const horizontal=Math.abs(vector.x)/span;
  const skyWeight=horizontal**4;
  // A steep downward screen chord should bow more to its left than an upward
  // chord bows to its right, matching the two annotated rotated views.
  const sideBend=span*(.08-.02*vector.y/span)*(1-skyWeight);
  const skyLift=span*.31*skyWeight;
  const bow={x:normal.x*sideBend,y:normal.y*sideBend-skyLift};
  const chord={x:last.x-start.x,y:last.y-start.y};
  const chordNormal={x:-chord.y/span,y:chord.x/span};
  const sagitta=bow.x*chordNormal.x+bow.y*chordNormal.y;
  // A vertical lift contains a component along the projected ground chord.
  // That longitudinal component made the previous quadratic look lopsided at
  // diagonal camera bearings. Project onto the chord normal, then use exact
  // circle geometry. Keep the minor arc so its endpoints never form hooks.
  const isStraight=Math.abs(sagitta)<span*1e-5;
  const signedRadius=isStraight?0:(span*span+4*sagitta*sagitta)/(8*sagitta);
  const center={x:(start.x+last.x)/2+chordNormal.x*(sagitta-signedRadius),
   y:(start.y+last.y)/2+chordNormal.y*(sagitta-signedRadius)};
  const radius=Math.abs(signedRadius);
  const startAngle=Math.atan2(start.y-center.y,start.x-center.x);
  const sweep=-4*Math.atan2(2*sagitta,span);
  function project(p){
   const t=clamp(Number.isFinite(p.airArcProgress)?p.airArcProgress:closestProgress(p));
   if(t===0)return start;
   if(t===1)return last;
   if(isStraight)return {x:lerp(start.x,last.x,t),y:lerp(start.y,last.y,t)};
   const angle=startAngle+sweep*t;
   return {x:center.x+radius*Math.cos(angle),y:center.y+radius*Math.sin(angle)};
  }
  function at(t){return project({...coordinateAt(t),airArcProgress:clamp(t)});}
  return {project,at,blend};
 }
 return {snapshot,closestProgress,fractions};
}

export function setSimulatedFlightScreenArc(mapView,arc){
 if(arc)activeArcs.set(mapView,arc);else activeArcs.delete(mapView);
}

export function projectSimulatedFlightTraveler(mapView,coordinate){
 const arc=activeArcs.get(mapView);
 if(!arc||!coordinate)return null;
 const {clientWidth:width,clientHeight:height}=mapView.container||{};
 const shape=arc.snapshot(width>0&&height>0?{width,height}:null);
 const t=arc.closestProgress(coordinate),point=shape.project({...coordinate,airArcProgress:t});
 if(!finite(point))return null;
 const before=shape.at(Math.max(0,t-.0005)),after=shape.at(Math.min(1,t+.0005));
 const dx=after?.x-before?.x,dy=after?.y-before?.y;
 const heading=Number.isFinite(dx)&&Number.isFinite(dy)&&Math.hypot(dx,dy)>.00001
  ?Math.atan2(dx,-dy)*180/Math.PI:null;
 return {point,heading};
}
