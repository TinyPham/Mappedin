import defaults from '../config/arrivalGateProjectionMarkers.json' with {type:'json'};
import {resolveArrivalGateProjection} from '../navigation/arrivalGateProjection.js';

/**
 * @typedef {{
 *   latitude?: number | string, lat?: number | string,
 *   longitude?: number | string, lng?: number | string, lon?: number | string,
 *   floorId?: string, floor?: {id: string},
 * }} ArrivalProjectionPoint
 * @typedef {ArrivalProjectionPoint & {
 *   id?: string, mappedinId?: string, kind?: string,
 *   coordinate?: ArrivalProjectionPoint, center?: ArrivalProjectionPoint, anchor?: ArrivalProjectionPoint,
 *   arrivalGateProjection?: {sourceMappedinId?: string},
 * }} ArrivalProjectionNode
 */

/**
 * Flight-request markers only. Never changes waypoints, routing or SDK objects.
 * @param {{
 *   mapView: Pick<import('@mappedin/mappedin-js').MapView,
 *     'container' | 'createCoordinate' | 'currentFloor' | 'getScreenCoordinateFromCoordinate' | 'on' | 'off'>,
 *   mapId: string,
 *   resolveObject?: (id: string) => ArrivalProjectionNode | null | undefined,
 *   getGate?: (id: string) => import('./aviationMarkerPolicy.js').AviationMarkerGate | null | undefined,
 *   storage?: Pick<Storage, 'removeItem'> | (() => Pick<Storage, 'removeItem'> | null | undefined) | null,
 *   enabled?: boolean,
 *   departureFloorId?: string,
 *   arrivalFloorId?: string,
 *   color?: string,
 *   displayFloorIds?: readonly string[],
 * }} options
 */
export function createArrivalGateProjectionMarkerController({mapView,mapId,resolveObject,getGate,
 storage=()=>globalThis.localStorage,enabled=defaults.enabled,departureFloorId=defaults.departureFloorId,
 arrivalFloorId=defaults.arrivalFloorId,color=defaults.color,displayFloorIds=defaults.displayFloorIds||[]}={}){
 const entries=new Map(),events=['camera-change','post-render','resize','floor-change'];
 const key=`arrival-gate-projection-markers:v1:${mapId}`;
 const displayFloors=new Set([arrivalFloorId,...displayFloorIds]);
 const doc=mapView.container.ownerDocument;
 let disposed=false;
 // Remove this map's old debug references, without touching other local data.
 // Flight markers are intentionally never saved or restored.
 try{(typeof storage==='function'?storage():storage)?.removeItem(key);}catch{/* Storage may be blocked. */}
 function refresh(){
  if(disposed)return;
  const currentFloorId=mapView.currentFloor?.id;
  for(const entry of entries.values()){
   entry.element.hidden=!displayFloors.has(currentFloorId);
   if(entry.element.hidden)continue;
   try{
    if(!entry.displayCoordinates.has(currentFloorId))entry.displayCoordinates.set(currentFloorId,
      mapView.createCoordinate({...entry.coordinate,floorId:currentFloorId}));
    const p=mapView.getScreenCoordinateFromCoordinate(entry.displayCoordinates.get(currentFloorId));
    entry.element.hidden=!Number.isFinite(p?.x)||!Number.isFinite(p?.y);
    if(!entry.element.hidden){entry.element.style.left=`${p.x}px`;entry.element.style.top=`${p.y}px`;}
   }catch{entry.element.hidden=true;}
  }
 }
 function add(node){
  if(!enabled||disposed||!node||node.kind==='outdoor')return false;
  const id=node.arrivalGateProjection?.sourceMappedinId||node.id||node.mappedinId;
  if(typeof id!=='string'||entries.has(id))return false;
  const object=resolveObject?.(id)||node,gate=getGate?.(id);
  if(!gate||!Number.isInteger(Number(gate.gateNo))||Number(gate.gateNo)<1)return false;
  const resolved=resolveArrivalGateProjection(object,{arrivalFloorId});
  if(!resolved||resolved.projection.sourceFloorId!==departureFloorId)return false;
  const projected=resolved.coordinate;
  const sdkCoordinate=mapView.createCoordinate(projected);
  const element=doc.createElement('div');
  element.className='arrival-gate-projection-marker';element.dataset.arrivalProjectionGate=id;
  element.setAttribute('role','img');element.setAttribute('aria-label',`Điểm đối chiếu Gate ${gate.gateNo} ở tầng 1`);
  element.title=`Điểm gate đến ${gate.gateNo} trên tầng 1`;
  Object.assign(element.style,{position:'absolute',width:'16px',height:'16px',background:color,border:'3px solid white',
   borderRadius:'50%',boxShadow:`0 0 0 2px ${color},0 2px 7px #0005`,transform:'translate(-50%,-50%)',
   pointerEvents:'none',zIndex:'25'});
  mapView.container.append(element);
  entries.set(id,{id,gateNo:Number(gate.gateNo),coordinate:projected,element,
   displayCoordinates:new Map([[arrivalFloorId,sdkCoordinate]])});
  return true;
 }
 function clear(){for(const entry of entries.values())entry.element.remove();entries.clear();}
 if(enabled){
  for(const event of events)mapView.on(event,refresh);
  refresh();
 }
 return {
  /** @param {{flight?: {ArrDep?: string, FlightId?: number | string} | null, gate?: ArrivalProjectionNode | null, accessMode?: string | null}} [request] */
  showForArrival({flight,gate,accessMode}={}){
   clear();
   if(flight?.ArrDep!=='A'||!Number.isSafeInteger(Number(flight.FlightId))||Number(flight.FlightId)<=0||accessMode==='remote-bus')return;
   add(gate);refresh();
  },
  refresh,
  getState:()=>[...entries.values()].map(e=>({id:e.id,gateNo:e.gateNo,coordinate:{...e.coordinate}})),
  clear,
  dispose(){if(disposed)return;for(const event of events)mapView.off(event,refresh);
   for(const entry of entries.values())entry.element.remove();entries.clear();disposed=true;}
 };
}
