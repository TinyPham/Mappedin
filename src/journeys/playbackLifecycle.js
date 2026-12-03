// Route changes and playback changes are separate: seeking/restarting the same
// route must invalidate frames that are waiting for an asynchronous floor change.
/** @param {() => number} getRouteVersion */
export function createPlaybackLifecycle(getRouteVersion) {
 let epoch=0;
 let queue=Promise.resolve(true);
 const capture=()=>({epoch,routeVersion:getRouteVersion()});
 /** @param {ReturnType<typeof capture>} token */
 const isCurrent=token=>token.epoch===epoch&&token.routeVersion===getRouteVersion();
 return {
  capture,isCurrent,
  invalidate(){epoch++;return capture();},
  /** @param {ReturnType<typeof capture>} token @param {string | null | undefined} floorId
   * @param {{currentFloor?: {id: string} | null, setFloor: (id: string) => void | Promise<void>}} mapView */
  changeFloor(token,floorId,mapView){
   queue=queue.catch(()=>{}).then(async()=>{
    if(!isCurrent(token))return false;
    if(floorId&&floorId!==mapView.currentFloor?.id)await mapView.setFloor(floorId);
    return isCurrent(token);
   });
   return queue;
  }
 };
}
