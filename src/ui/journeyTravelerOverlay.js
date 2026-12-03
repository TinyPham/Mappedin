import {renderApprovedJourneyTraveler} from './journeyTravelerArtwork.js';
import {JOURNEY_TRAVELER_COLOR} from './journeyTravelerMarker.js';
import {projectSimulatedFlightTraveler} from '../map/simulatedFlightScreenArc.js';

/**
 * @typedef {import('../navigation/fullJourneyRouting.js').JourneyPoint} JourneyPoint
 * @typedef {import('../navigation/fullJourneyRouting.js').JourneyLegKind} JourneyLegKind
 * @typedef {{kind?: JourneyLegKind|null, phase?: string, elapsedSeconds?: number}} TravelerPlaybackState
 * @typedef {TravelerPlaybackState & {coordinate?: JourneyPoint|null, heading?: number|null,
 *   travelMode?: import('../navigation/fullJourneyRouting.js').JourneyTravelMode|'airplane'|null,
 *   routeTangent?: {from: JourneyPoint, to: JourneyPoint}}} TravelerFrame
 * @typedef {{signal?: AbortSignal, isCurrent?: () => boolean, commit?: (effect: () => void) => void}} TravelerGuard
 */

/** The approved 2.5D preview. Position and tangent use the final Mappedin scene.
 * The person stays upright; gait uses playback time, including pause and speed.
 * getNativeState is retained only for optional legacy native-model integrations.
 * @param {{
 *   mapView?: Pick<import('@mappedin/mappedin-js').MapView,
 *     'container'|'on'|'off'|'createCoordinate'|'getScreenCoordinateFromCoordinate'>,
 *   getNativeState?: () => {active?: boolean}|null|undefined,
 *   getPlaybackState?: () => TravelerPlaybackState|null|undefined,
 *   getColor?: () => string, requestFrame?: typeof requestAnimationFrame, cancelFrame?: typeof cancelAnimationFrame
 * }} [options]
 */
export function createJourneyTravelerOverlay({mapView,getNativeState=()=>null,
 getPlaybackState,getColor=()=>JOURNEY_TRAVELER_COLOR,
 requestFrame=globalThis.requestAnimationFrame?.bind(globalThis),
 cancelFrame=globalThis.cancelAnimationFrame?.bind(globalThis)}={}){
 const container=mapView?.container,doc=container?.ownerDocument;
 const supported=Boolean(doc?.createElement&&container?.append);
 const events=['camera-change','post-render','resize','floor-change'];
 let element=null,latest=null,lastMarkup=null,disposed=false,bound=false,raf=null,painted=null;
 const stopFrames=()=>{if(raf!==null){cancelFrame?.(raf);raf=null;}};
 const unbind=()=>{if(bound){for(const event of events)mapView.off?.(event,refresh);bound=false;}};
 const bind=()=>{if(!bound){for(const event of events)mapView.on?.(event,refresh);bound=true;}};
 function refresh(){
  if(!element||disposed)return;
  if(!latest||getNativeState?.()?.active){element.hidden=true;stopFrames();return;}
  const c=latest.coordinate;
  // Outdoor.map.project describes the intermediate map texture, before it is
  // placed in the Mappedin scene. At a pitch its pixels differ from the final
  // visible road. Project the ground in that final scene, just like indoor floors.
  const project=coordinate=>mapView.getScreenCoordinateFromCoordinate(mapView.createCoordinate({
   latitude:coordinate.latitude,longitude:coordinate.longitude,
   verticalOffset:latest.kind==='air'?(coordinate.visualAltitudeMeters||0):0,
   ...(latest.kind==='air'&&coordinate.airDisplayFloorId?{floorId:coordinate.airDisplayFloorId}:
     latest.kind==='indoor'&&coordinate.floorId?{floorId:coordinate.floorId}:{}),
  }));
  const illustrativeFlight=latest.kind==='air'?projectSimulatedFlightTraveler(mapView,c):null;
  let point;
  try{point=illustrativeFlight?.point||project(c);}catch{element.hidden=true;stopFrames();return;}
  if(!Number.isFinite(point?.x)||!Number.isFinite(point?.y)){element.hidden=true;stopFrames();return;}
  let screenHeading=illustrativeFlight?.heading??painted?.screenHeading??0;
  if(illustrativeFlight?.heading==null)try{
   const angle=latest.heading*Math.PI/180;
   // A five-meter probe rounds to the same screen point at country-level zoom.
   const tangentMeters=latest.kind==='air'?10000:5;
   const next=project({...c,latitude:c.latitude+tangentMeters*Math.cos(angle)/111320,
    longitude:c.longitude+tangentMeters*Math.sin(angle)/(111320*Math.cos(c.latitude*Math.PI/180))});
   const tangent=latest.kind==='air'&&latest.routeTangent;
   const from=tangent?project(tangent.from):point,to=tangent?project(tangent.to):next;
   const dx=to.x-from.x,dy=to.y-from.y;
   if(Number.isFinite(dx)&&Number.isFinite(dy)&&Math.hypot(dx,dy)>.0001)
    screenHeading=Math.atan2(dx,-dy)*180/Math.PI;
  }catch{ /* Retain the last valid tangent during an intermediate camera pose. */ }
  const live=getPlaybackState?.()||latest;
  const elapsed=Number.isFinite(live.elapsedSeconds)?live.elapsedSeconds:latest.elapsedSeconds;
  const cycles=((elapsed*.9)%1+1)%1;
  const walking=latest.mode==='pedestrian'&&live.phase==='playing'&&live.kind!=='gap';
  const markup=renderApprovedJourneyTraveler({mode:latest.mode,heading:screenHeading,
   cycles:Math.floor(cycles*30)/30,color:latest.color});
  if(markup!==lastMarkup){element.innerHTML=markup;lastMarkup=markup;}
  element.style.transform=`translate3d(${point.x-128}px, ${point.y-128}px, 0)`;
  element.style.setProperty?.('--journey-heading',`${screenHeading}deg`);
  element.hidden=false;
  painted={...latest,screenHeading,point:{x:point.x,y:point.y},cycles,walking,phase:live.phase};
  if(walking&&raf===null&&requestFrame)raf=requestFrame(tick);
  else if(!walking)stopFrames();
 }
 function tick(){raf=null;refresh();}
 const getState=()=>Object.freeze({supported,disposed,renderer:'approved-2.5d',
  active:Boolean(latest&&element&&!element.hidden),pending:false,modelId:null,
  mode:latest?.mode??null,color:latest?.color??null,heading:latest?.heading??null,
  coordinate:latest?Object.freeze({...latest.coordinate}):null,
  screenHeading:painted?.screenHeading??null,walkPhase:painted?.cycles??null,
  walking:painted?.walking??false,phase:painted?.phase??null,
  projectedAnchor:painted?Object.freeze({...painted.point}):null,
  routeAnchor:painted?Object.freeze({...painted.point}):null,
  projectionErrorPixels:painted?0:null,error:null});
 const api={
  /** @param {TravelerFrame} frame @param {TravelerGuard} [guard] */
  update(frame,guard){
   const valid=()=>!disposed&&!guard?.signal?.aborted&&(typeof guard?.isCurrent!=='function'||guard.isCurrent());
   if(!valid()||!supported||!Number.isFinite(frame?.coordinate?.latitude)||!Number.isFinite(frame?.coordinate?.longitude))return false;
   let handled=false;
   const effect=()=>{
    if(!valid())return;
    if(!element){
     element=doc.createElement('div');element.className='journey-traveler-overlay';
     Object.assign(element.style,{position:'absolute',left:'0',top:'0',width:'256px',height:'256px',pointerEvents:'none',zIndex:'20'});
     container.append(element);
    }
    const kind=frame.kind==='gap'?latest?.kind||(frame.coordinate.floorId?'indoor':'road'):frame.kind;
    const requested=frame.travelMode||latest?.mode;
    const mode=kind==='air'?'airplane':['car','motorcycle','pedestrian'].includes(requested)?requested:kind==='road'?'car':'pedestrian';
    const color=getColor();
    latest={kind,mode,coordinate:{...frame.coordinate},routeTangent:frame.routeTangent,
     heading:Number.isFinite(frame.heading)?frame.heading:latest?.heading??0,
     phase:frame.phase||'paused',elapsedSeconds:Number.isFinite(frame.elapsedSeconds)?frame.elapsedSeconds:0,
     color:typeof color==='string'&&/^#[0-9a-f]{6}$/i.test(color)?color:JOURNEY_TRAVELER_COLOR};
    bind();refresh();handled=!element.hidden;
   };
   if(guard?.commit)guard.commit(effect);else effect();
   return handled;
  },
  clear(){latest=null;painted=null;stopFrames();unbind();if(element)element.hidden=true;return getState();},
  dispose(){if(!disposed){api.clear();disposed=true;element?.remove();element=null;}return getState();},
  getState,
 };
 return Object.freeze(api);
}
