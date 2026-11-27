import config from '../config/arrivalAirSimulation.json' with {type:'json'};
import {splitProjectedAirEdge} from '../navigation/airTrackProjection.js';
import {createSimulatedFlightScreenArc,setSimulatedFlightScreenArc} from './simulatedFlightScreenArc.js';
const isGeographic=p=>Number.isFinite(p?.latitude)&&Math.abs(p.latitude)<=90&&
 Number.isFinite(p?.longitude)&&Math.abs(p.longitude)<=180;
// Allow a narrow longitude overshoot for projectors that temporarily expose
// unwrapped screen coordinates (e.g. when crossing the map's edge).
const isProjectable=p=>Number.isFinite(p?.latitude)&&Math.abs(p.latitude)<=90&&
 Number.isFinite(p?.longitude)&&Math.abs(p.longitude)<=360;

// Discard unstable final-scene projections near the camera horizon. The clipping
// below handles ordinary off-screen coordinates without creating huge SVG edges.
function projectedPoint(point,viewport){
 if(!Number.isFinite(point?.x)||!Number.isFinite(point?.y))return null;
 if(viewport&&(Math.abs(point.x)>viewport.width*24||Math.abs(point.y)>viewport.height*24))return null;
 return point;
}

function clipToViewport(from,to,viewport){
 if(!viewport)return {from,to};
 const dx=to.x-from.x,dy=to.y-from.y;
 let enter=0,exit=1;
 for(const [p,q] of [[-dx,from.x],[dx,viewport.width-from.x],[-dy,from.y],[dy,viewport.height-from.y]]){
  if(p===0){if(q<0)return null;continue;}
  const t=q/p;
  if(p<0)enter=Math.max(enter,t);else exit=Math.min(exit,t);
  if(enter>exit)return null;
 }
 return {from:{x:from.x+enter*dx,y:from.y+enter*dy},to:{x:from.x+exit*dx,y:from.y+exit*dy}};
}

const MAX_SCREEN_CHORD_PIXELS=96;
const MAX_SCREEN_DEVIATION_PIXELS=.6;
// The illustrative flight is one smoothly curved screen-space arch. Tessellate
// it more finely than projected provider paths so SVG chords never appear as
// facets when the camera rotates, pitches or zooms in.
const MAX_CIRCULAR_CHORD_PIXELS=12;
const MAX_CIRCULAR_DEVIATION_PIXELS=.1;
// projectedPoint accepts coordinates up to 24 viewports away. At the largest
// valid span, ten binary subdivisions are enough to bring a visible chord below
// MAX_SCREEN_CHORD_PIXELS before viewport clipping, including close zoom/pitch.
const MAX_PROJECTION_SUBDIVISION_DEPTH=10;

function midpointCoordinate(a,b){
 return {
  latitude:(a.latitude+b.latitude)/2,
  longitude:(a.longitude+b.longitude)/2,
  visualAltitudeMeters:((a.visualAltitudeMeters||0)+(b.visualAltitudeMeters||0))/2,
  ...(Number.isFinite(a.airArcProgress)&&Number.isFinite(b.airArcProgress)?
   {airArcProgress:(a.airArcProgress+b.airArcProgress)/2}:{}),
  ...(a.airDisplayFloorId||b.airDisplayFloorId?{airDisplayFloorId:a.airDisplayFloorId||b.airDisplayFloorId}:{})
 };
}

function pointToChordDistance(point,from,to){
 const dx=to.x-from.x,dy=to.y-from.y,denominator=dx*dx+dy*dy;
 if(denominator<=Number.EPSILON)return Math.hypot(point.x-from.x,point.y-from.y);
 const t=Math.max(0,Math.min(1,((point.x-from.x)*dx+(point.y-from.y)*dy)/denominator));
 return Math.hypot(point.x-(from.x+t*dx),point.y-(from.y+t*dy));
}
// A screen-space arch can span millions of pixels at close zoom. Subdivide
// its visible portion directly; geographic segment endpoints far outside the
// viewport must never cause a nearby piece of the arc to disappear.
function visibleCircularArcEdges(shape,viewport){
 const result=[];
 const visit=(t0,from,t1,to,depth)=>{
  if(!Number.isFinite(from?.x)||!Number.isFinite(from?.y)||
     !Number.isFinite(to?.x)||!Number.isFinite(to?.y))return;
  const tm=(t0+t1)/2,mid=shape.at(tm);
  if(!Number.isFinite(mid?.x)||!Number.isFinite(mid?.y))return;
  const sagitta=pointToChordDistance(mid,from,to);
  // The arc between two samples lies within the chord's bounding rectangle
  // expanded by its sagitta. This bound safely prunes distant portions.
  if(viewport&&(
   Math.max(from.x,to.x)+sagitta<0||Math.min(from.x,to.x)-sagitta>viewport.width||
   Math.max(from.y,to.y)+sagitta<0||Math.min(from.y,to.y)-sagitta>viewport.height))return;
  const chord=Math.hypot(to.x-from.x,to.y-from.y);
  if((chord>MAX_CIRCULAR_CHORD_PIXELS||sagitta>MAX_CIRCULAR_DEVIATION_PIXELS)&&depth<40){
   visit(t0,from,tm,mid,depth+1);
   visit(tm,mid,t1,to,depth+1);
  }else result.push({from,to});
 };
 visit(0,shape.at(0),1,shape.at(1),0);
 return result;
}
/** Both the curve and airplane use the final scene projection, including the
 * same illustrative elevation. No map-texture pixels or lateral bend offsets.
 */
export function createArrivalAirArcOverlay({mapView,requestFrame=globalThis.requestAnimationFrame?.bind(globalThis),
 cancelFrame=globalThis.cancelAnimationFrame?.bind(globalThis),now=()=>performance.now()}={}){
 const doc=mapView?.container?.ownerDocument,ns='http://www.w3.org/2000/svg',events=['camera-change','post-render','resize','floor-change'];
 let svg=null,items=[],raf=null,disposed=false,snapshot=null,mode='all',lastPaint=0;
 const supported=Boolean(doc?.createElementNS&&mapView?.container?.append);
 const project=p=>mapView.getScreenCoordinateFromCoordinate(mapView.createCoordinate({latitude:p.latitude,longitude:p.longitude,
  verticalOffset:p.visualAltitudeMeters||0,...(p.airDisplayFloorId?{floorId:p.airDisplayFloorId}:{})}));
 const adaptiveProjectedEdges=(a,b,viewport,projectCoordinate=project)=>{
  let from,to;
  try{from=projectedPoint(projectCoordinate(a),viewport);to=projectedPoint(projectCoordinate(b),viewport);}catch{return [];}
  if(!from||!to)return [];
  const subdivide=(left,right,leftProjected,rightProjected,depth)=>{
   const middle=midpointCoordinate(left,right);let middleProjected;
   try{middleProjected=projectedPoint(projectCoordinate(middle),viewport);}catch{return [];}
   // A missing midpoint is normally a camera-horizon singularity. Do not draw
   // a chord through it; that is the long diagonal artifact visible at pitch.
   if(!middleProjected)return [];
   const chord=Math.hypot(rightProjected.x-leftProjected.x,rightProjected.y-leftProjected.y);
   const deviation=pointToChordDistance(middleProjected,leftProjected,rightProjected);
   const needsSubdivision=chord>MAX_SCREEN_CHORD_PIXELS||deviation>MAX_SCREEN_DEVIATION_PIXELS;
   if(needsSubdivision){
    if(depth>=MAX_PROJECTION_SUBDIVISION_DEPTH)return [];
    return [...subdivide(left,middle,leftProjected,middleProjected,depth+1),
      ...subdivide(middle,right,middleProjected,rightProjected,depth+1)];
   }
   return [{from:leftProjected,to:rightProjected}];
  };
  return subdivide(a,b,from,to,0);
 };
 function paint(){
  if(!svg||disposed)return;
  const phase=(now()/1000/config.arrowCycleSeconds)%1;
  const width=mapView.container.clientWidth,height=mapView.container.clientHeight;
  const viewport=width>0&&height>0?{width,height}:null;
  for(const item of items){
   // Re-tessellate in screen space on every camera paint. Geographic spacing is
   // not enough: a perspective projection can bend strongly between two stored
   // route samples when zoomed in or pitched. Adaptive screen-space sampling
   // keeps the rendered arc smooth without globally inflating route geometry.
   const lengths=[],edges=[];let total=0,d='',lastEnd=null;
   const appendEdge=projectedEdge=>{
     const clipped=clipToViewport(projectedEdge.from,projectedEdge.to,viewport);
     if(!clipped){lastEnd=null;return;}
     const {from,to}=clipped,length=Math.hypot(to.x-from.x,to.y-from.y);
     if(length<=.0001)return;
     if(!lastEnd||Math.hypot(lastEnd.x-from.x,lastEnd.y-from.y)>.001)
      d+=`M${from.x.toFixed(3)},${from.y.toFixed(3)} `;
     d+=`L${to.x.toFixed(3)},${to.y.toFixed(3)} `;
     lastEnd=to;
     edges.push({from,to,start:total,length});total+=length;lengths.push(total);
   };
   if(item.screenArc){
    for(const edge of visibleCircularArcEdges(item.screenArc.snapshot(viewport),viewport))appendEdge(edge);
   }else for(let i=1;i<item.coordinates.length;i++){
    const wrap=isGeographic(item.coordinates[i-1])&&isGeographic(item.coordinates[i])&&
     Math.abs(item.coordinates[i].longitude-item.coordinates[i-1].longitude)>180;
    if(wrap||!isProjectable(item.coordinates[i-1])||!isProjectable(item.coordinates[i])){lastEnd=null;continue;}
    const projectedEdges=adaptiveProjectedEdges(item.coordinates[i-1],item.coordinates[i],viewport);
    if(!projectedEdges.length){lastEnd=null;continue;}
    for(const projectedEdge of projectedEdges)appendEdge(projectedEdge);
    }
   item.line.setAttribute('d',d);
   if(!edges.length)item.group.setAttribute('visibility','hidden');else item.group.removeAttribute('visibility');
   item.arrows.forEach((arrow,i)=>{
    const distance=((i/item.arrows.length+phase)%1)*total,index=lengths.findIndex(x=>x>=distance),edge=edges[index];
    if(!edge||total<50){arrow.setAttribute('visibility','hidden');return;}
    arrow.removeAttribute('visibility');const f=(distance-edge.start)/edge.length,x=edge.from.x+(edge.to.x-edge.from.x)*f,y=edge.from.y+(edge.to.y-edge.from.y)*f;
    arrow.setAttribute('transform',`translate(${x},${y}) rotate(${Math.atan2(edge.to.y-edge.from.y,edge.to.x-edge.from.x)*180/Math.PI})`);
   });
  }
 }
 function tick(){raf=null;if(!items.length||disposed)return;const time=now();if(time-lastPaint>60){paint();lastPaint=time;}raf=requestFrame?.(tick)??null;}
 function clear(){if(raf!==null)cancelFrame?.(raf);raf=null;svg?.remove();svg=null;items=[];snapshot=null;setSimulatedFlightScreenArc(mapView,null);}
 const api={
  show(journey,nextMode='all'){
   if(disposed||!supported)return;
   if(snapshot===journey&&mode===nextMode){paint();return;}
   clear();snapshot=journey;mode=nextMode;
   const legs=nextMode==='indoor'?[]:(journey?.legs||[]).filter(l=>l.kind==='air'&&l.visualArc);
   if(!legs.length)return;
   svg=doc.createElementNS(ns,'svg');svg.classList.add('arrival-air-arc-overlay');svg.setAttribute('aria-hidden','true');
   Object.assign(svg.style,{position:'absolute',inset:'0',width:'100%',height:'100%',pointerEvents:'none',overflow:'hidden',zIndex:'19'});
   for(const leg of legs){
    const group=doc.createElementNS(ns,'g'),line=doc.createElementNS(ns,'path');
    line.setAttribute('fill','none');line.setAttribute('stroke','#2875d5');line.setAttribute('stroke-width','4');line.setAttribute('stroke-linecap','round');line.setAttribute('stroke-linejoin','round');
    group.append(line);const arrows=[];
    if(config.arrows)for(let i=0;i<8;i++){
     const arrow=doc.createElementNS(ns,'path');arrow.setAttribute('d','M -5,-4 L 1,0 L -5,4');arrow.setAttribute('fill','none');arrow.setAttribute('stroke','white');arrow.setAttribute('stroke-width','2');arrow.setAttribute('stroke-linecap','round');arrow.setAttribute('stroke-linejoin','round');group.append(arrow);arrows.push(arrow);
    }
    const screenArc=leg.coordinates.length>=2&&leg.coordinates.some(p=>(p.visualAltitudeMeters||0)>0)
     ?createSimulatedFlightScreenArc(mapView,leg.coordinates):null;
    const fractions=screenArc?.fractions;
    const coordinates=[{...leg.coordinates[0],...(fractions?{airArcProgress:fractions[0]}:{})}];
    for(let i=1;i<leg.coordinates.length;i++){
     const a=leg.coordinates[i-1],b=leg.coordinates[i];
     const parts=isGeographic(a)&&isGeographic(b)?splitProjectedAirEdge(a,b):[[a,b]];
     if(parts.length>1){
      const mid=fractions?(fractions[i-1]+fractions[i])/2:undefined;
      coordinates.push({...parts[0][1],...(fractions?{airArcProgress:mid}:{})},
       {...parts[1][0],...(fractions?{airArcProgress:mid}:{})});
     }
     coordinates.push({...b,...(fractions?{airArcProgress:fractions[i]}:{})});
    }
    svg.append(group);items.push({coordinates,group,line,arrows,screenArc});
   }
   setSimulatedFlightScreenArc(mapView,items.find(item=>item.screenArc)?.screenArc||null);
   mapView.container.append(svg);paint();if(config.arrows)raf=requestFrame?.(tick)??null;
  },clear,
  getState:()=>({active:items.length>0,mode,arrows:items.reduce((n,x)=>n+x.arrows.length,0)}),
  dispose(){clear();disposed=true;for(const event of events)mapView.off?.(event,paint);}
 };
 if(supported)for(const event of events)mapView.on?.(event,paint);
 return api;
}
