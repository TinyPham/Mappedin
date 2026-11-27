/** Tracks non-interactive cross-floor copies without letting late SDK loads reappear. */
export function createModelShadowLifecycle({remove,currentFloor,sourceExists}){
  const instances=[];
  const sourceVersions=new Map();
  let run=0;
  const safelyRemove=instance=>{try{remove(instance);}catch{}};
  const version=uuid=>sourceVersions.get(uuid)||0;
  return {
    get size(){return instances.length;},
    beginRefresh(){
      run++;
      for(const shadow of instances)safelyRemove(shadow.instance);
      instances.length=0;
      return run;
    },
    capture(uuid){return {run,version:version(uuid)};},
    removeSource(uuid){
      sourceVersions.set(uuid,version(uuid)+1);
      for(let i=instances.length-1;i>=0;i--){
        if(instances[i].uuid!==uuid)continue;
        safelyRemove(instances[i].instance);
        instances.splice(i,1);
      }
    },
    track(instance,uuid,floorId,stamp){
      const captured=typeof stamp==='number'?{run:stamp,version:0}:stamp;
      if(!captured||captured.run!==run||captured.version!==version(uuid)||currentFloor()!==floorId||!sourceExists(uuid)){
        safelyRemove(instance);
        return false;
      }
      instance._isShadow=true;
      instance._sourceUUID=uuid;
      instances.push({instance,uuid});
      return true;
    },
  };
}
