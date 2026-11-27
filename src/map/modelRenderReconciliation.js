/** The Mappedin SDK model instance must be recreated when its asset or floor changes. */
const near=(a,b,tolerance)=>Math.abs(Number(a??0)-Number(b??0))<=tolerance;
const coordinate=(model,key)=>model.originalCoordinate?.[key]??model[key];

/** Compare at SQL storage precision so an acknowledgement never jitters geometry. */
export function modelTransformChanged(previous,next){
  if(!previous||!next||modelsNeedingRecreation(previous,next))return true;
  if(!near(coordinate(previous,'latitude'),coordinate(next,'latitude'),1e-9)
    ||!near(coordinate(previous,'longitude'),coordinate(next,'longitude'),1e-9)
    ||!near(previous.elevation,next.elevation,0.0001))return true;
  return ['rotation','scale'].some(key=>[0,1,2].some(i=>!near(previous[key]?.[i]??(key==='scale'?1:0),next[key]?.[i]??(key==='scale'?1:0),key==='scale'?0.000001:0.0001)));
}

export function modelContentChanged(previous,next){
  return modelTransformChanged(previous,next)||['name','desc'].some(key=>(previous?.[key]||'')!==(next?.[key]||''))
    ||Boolean(previous?.displayWebsite)!==Boolean(next?.displayWebsite);
}

/** Existing version URLs remain cache keys; public viewer compatibility is unchanged. */
export function modelRequestUrl(url,admin,now=Date.now()){
  return admin||url.startsWith('data:')?url:`${url}?v=${now}`;
}

export function modelsNeedingRecreation(previous,next){
  return Boolean(previous&&next&&(previous.url!==next.url||previous.floorId!==next.floorId));
}

/** Determine rendered UUIDs that no longer match the authoritative visible snapshot. */
export function staleRenderedModelIds(instances,metadata,models){
  const expected=new Map(models.map(model=>[model.uuid,model]));
  const stale=[];
  for(const [uuid,instance] of instances){
    const current=metadata.get(instance.id),next=expected.get(uuid);
    if(!next||!current||modelsNeedingRecreation(current,next))stale.push(uuid);
  }
  return stale;
}
