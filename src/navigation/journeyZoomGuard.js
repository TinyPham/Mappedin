export const JOURNEY_OUTDOOR_MAX_ZOOM=18;
export const JOURNEY_INDOOR_MAX_ZOOM=21;

/**
 * Keep both renderers in a useful street-detail range during navigation.
 * Provider geometry can differ by meters; extreme overzoom magnifies that
 * difference and the native renderer's coordinate precision. No route snapping
 * or fabricated geometry is applied to conceal those differences.
 * @param {{
 *   mapView?: Pick<import('@mappedin/mappedin-js').MapView, 'Camera'|'on'|'off'>,
 *   getContext?: () => {active: boolean, kind?: 'indoor'|'road'}|null|undefined
 * }} [options]
 */
export function installJourneyZoomGuard({mapView,getContext=()=>({active:false})}={}){
 const camera=mapView?.Camera;
 if(!camera?.setMaxZoomLevel||!camera?.set)throw new TypeError('JOURNEY_CAMERA_REQUIRED');
 let originalMax=null,disposed=false,applying=false;
 function refresh(){
  if(disposed||applying)return;
  applying=true;
  try{
   const context=getContext();
   if(!context?.active){
    if(originalMax!==null){camera.setMaxZoomLevel(originalMax);originalMax=null;}
    return;
   }
   if(originalMax===null)originalMax=Number.isFinite(camera.maxZoomLevel)?camera.maxZoomLevel:24;
   const maximum=context.kind==='indoor'?JOURNEY_INDOOR_MAX_ZOOM:JOURNEY_OUTDOOR_MAX_ZOOM;
   if(camera.maxZoomLevel!==maximum)camera.setMaxZoomLevel(maximum);
   if(camera.zoomLevel>maximum+.001){camera.cancelAnimation?.();camera.set({zoomLevel:maximum});}
  }finally{applying=false;}
 }
 const events=['camera-change','camera-bounds-change','floor-change'];
 for(const event of events)mapView.on?.(event,refresh);
 refresh();
 return Object.freeze({refresh,dispose(){
  if(disposed)return;disposed=true;
  for(const event of events)mapView.off?.(event,refresh);
  if(originalMax!==null){camera.setMaxZoomLevel(originalMax);originalMax=null;}
 }});
}
