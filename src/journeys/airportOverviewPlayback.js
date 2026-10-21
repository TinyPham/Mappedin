import {createOverviewVectorLayer} from './airportOverviewVectors.js';

const clamp=n=>Math.max(0,Math.min(1,n));
const meters=(a,b)=>Math.hypot((a.latitude-b.latitude)*111320,(a.longitude-b.longitude)*109200);
function sample(points,fraction){
 const lengths=points.slice(1).map((c,i)=>meters(points[i],c));
 let left=lengths.reduce((s,n)=>s+n,0)*clamp(fraction),i=0;
 for(;i<lengths.length-1&&left>lengths[i];i++)left-=lengths[i];
 const a=points[i],b=points[i+1]||a,t=lengths[i]?left/lengths[i]:0;
 return {latitude:a.latitude+(b.latitude-a.latitude)*t,longitude:a.longitude+(b.longitude-a.longitude)*t,floorId:a.floorId,
  bearing:Math.atan2((b.longitude-a.longitude)*Math.cos(a.latitude*Math.PI/180),b.latitude-a.latitude)*180/Math.PI};
}
const escape=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

/** Owns presentation effects only. One clock governs reveal, arrows and pulses. */
export function createAirportOverviewPlayback({mapView,mapData,onState=(_state)=>{},
 requestFrame=cb=>requestAnimationFrame(cb),cancelFrame=id=>cancelAnimationFrame(id),now=()=>performance.now()}){
 const floors=new Map(mapData.getByType('floor').map(f=>[f.id,f]));
 const objects=new Map(['space','area','object','point-of-interest','door'].flatMap(t=>{
  try{return mapData.getByType(t)||[];}catch{return [];}
 }).map(o=>[o.id,o]));
 let epoch=0,frame=null,status='stopped',scene=null,index=0,elapsed=0,speed=1,view='2d',lastTime=0;
 let snapshot=null,paths=[],markers=[],shapes=[],pulseShapes=[],active=[],highlights=[],savedColors=new Map(),queue=Promise.resolve(),lastPublish=-Infinity,phasePending=false,captionMarker=null,resumeWaiters=[],lastHeadDraw=-Infinity;
 const screenMarkers=new Map();
 let overlay=null,disposed=false,destroyPromise=null,focusing=false,focusInterrupted=false;
 if(typeof document!=='undefined'&&mapView.getScreenCoordinateFromCoordinate&&mapView.container){
  overlay=document.createElement('div');overlay.className='airport-overview-screen-layer';mapView.container.append(overlay);
 }
 const coordinate=c=>mapView.createCoordinate(c.latitude,c.longitude,floors.get(c.floorId));
 const vectors=createOverviewVectorLayer({mapView,coordinate});
 const cameraBearing=()=>-(scene?.geometryFrame?.angle||0)*180/Math.PI;
 const refreshScreenMarkers=()=>{
  if(overlay){const base=mapView.container.getBoundingClientRect(),sidebar=document.getElementById('main-sidebar-left')?.getBoundingClientRect();overlay.style.clipPath=`inset(0 0 0 ${Math.max(0,sidebar?.width?sidebar.right-base.left:0)}px)`;}
  for(const [marker,item] of screenMarkers){
   const point=item.coordinate;
   item.element.hidden=point.floorId!==mapView.currentFloor?.id;
   if(item.element.hidden)continue;
   // Borrow the static marker's floor-attached screen transform. The SDK's free-coordinate
   // projection uses a different altitude after floor-gap expansion.
   const rect=marker.contentEl.parentElement.getBoundingClientRect(),base=mapView.container.getBoundingClientRect();
   item.element.style.left=`${rect.left-base.left+rect.width/2}px`;item.element.style.top=`${rect.top-base.top+rect.height/2}px`;
  }
 };
 mapView.on?.('camera-change',refreshScreenMarkers);
 mapView.on?.('floor-change',refreshScreenMarkers);
 const addMarker=(point,html,options)=>{
  const marker=mapView.Markers.add(coordinate(point),html,options);
  if(overlay){
   const element=document.createElement('div');element.className='airport-overview-screen-marker';element.innerHTML=html;overlay.append(element);
   screenMarkers.set(marker,{coordinate:point,element});marker.contentEl.style.opacity='0';
  }
  return marker;
 };
 const removeMarker=marker=>{screenMarkers.get(marker)?.element.remove();screenMarkers.delete(marker);mapView.Markers.remove(marker);};
 const getState=()=>({status,title:scene?.title||'',caption:scene?.chapters[index]?.caption||'',
  progress:scene?clamp((index+elapsed/(scene.chapters[index]?.duration||1))/scene.chapters.length):0,
  chapterIndex:index,elapsed,floorId:scene?.chapters[index]?.floorId,pathCount:vectors?.count??paths.length,markerCount:markers.length,speed,view});
 const publish=()=>{lastPublish=now();onState(getState());};
 const restoreColors=()=>{
  for(const [o,state] of savedColors)mapView.updateState(o,state);
  for(const shape of pulseShapes){mapView.Shapes.remove(shape);shapes=shapes.filter(s=>s!==shape);}pulseShapes=[];
  savedColors.clear();highlights=[];
 };
 const removeEffects=()=>{
  if(frame!==null)cancelFrame(frame);frame=null;
  for(const p of paths)mapView.Paths.remove(p);paths=[];
  vectors?.clear();
  restoreColors();for(const shape of shapes)mapView.Shapes.remove(shape);shapes=[];
  for(const m of markers)removeMarker(m);markers=[];active=[];captionMarker=null;
 };
 const enqueue=operation=>{queue=queue.catch(()=>{}).then(operation);return queue;};
 const releaseWaiters=()=>{for(const resolve of resumeWaiters)resolve();resumeWaiters=[];};
 const waitForResume=()=>status==='paused'?new Promise(resolve=>resumeWaiters.push(resolve)):Promise.resolve();
 const settleClock=()=>{if(status==='playing'&&!phasePending){const time=now();elapsed=Math.min(scene.chapters[index].duration,elapsed+Math.max(0,time-lastTime)*speed);lastTime=time;draw();}};
 const capture=()=>({floorId:mapView.currentFloor?.id,camera:{center:mapView.Camera.center,
  zoomLevel:mapView.Camera.zoomLevel,bearing:mapView.Camera.bearing,pitch:mapView.Camera.pitch}});
 const screenPadding=()=>{
  const rect=mapView.container?.getBoundingClientRect?.();
  if(!rect||typeof document==='undefined')return {top:.13,left:.05,bottom:.12,right:.32,type:'portion'};
  const sidebar=document.getElementById('main-sidebar-left')?.getBoundingClientRect();
  const panel=document.getElementById('airport-journey-dialog');
  const box=panel&&!panel.hidden?panel.getBoundingClientRect():null;
  return {top:90,bottom:70,type:'pixel',
   left:Math.min(rect.width*.4,Math.max(45,sidebar?.width?sidebar.right-rect.left+20:45)),
   right:Math.min(rect.width*.4,Math.max(60,box?rect.right-box.left+20:60))};
 };
 const fit=chapter=>{
  const points=chapter.focus?.filter(c=>c.floorId===chapter.floorId)||[];if(!points.length)return null;
  if(mapView.Camera.getFocusOnTransform){
   const target=mapView.Camera.getFocusOnTransform(points.map(coordinate),{
    maxZoomLevel:chapter.role==='gate-fan'?17.6:18.3,
    bearing:cameraBearing(),pitch:0,
    screenOffsets:screenPadding(),
   });
   // Leave room for the selector and perspective foreshortening on elevated floors.
   target.zoomLevel=(target.zoomLevel||17)-.8;
   return target;
  }
  const xs=points.map(c=>c.longitude),ys=points.map(c=>c.latitude);
  const lat=(Math.max(...ys)+Math.min(...ys))/2,lon=(Math.max(...xs)+Math.min(...xs))/2;
  const extent=Math.max((Math.max(...xs)-Math.min(...xs))*109200,(Math.max(...ys)-Math.min(...ys))*111320,100);
  return {center:coordinate({latitude:lat,longitude:lon,floorId:chapter.floorId}),
   zoomLevel:Math.max(15.8,Math.min(18.8,18.1-Math.log2(extent/220))),
   bearing:cameraBearing(),pitch:0};
 };
 const focusCamera=async(chapter,duration)=>{
  const points=chapter.focus?.filter(c=>c.floorId===chapter.floorId)||[];
  if(points.length&&mapView.Camera.focusOn){
   // focusOn keeps the elevated floor's full 3D center; animateTo only uses its horizontal center.
   await mapView.Camera.focusOn(points.map(coordinate),{duration,
    maxZoomLevel:chapter.role==='gate-fan'?17.0:18.0,bearing:cameraBearing(),pitch:0,
    screenOffsets:screenPadding()});
  }else{const target=fit(chapter);if(target)await mapView.Camera.animateTo(target,{duration});}
 };
 function draw(){
  const chapter=scene.chapters[index],progress=clamp(elapsed/chapter.duration),reveal=clamp(progress/.78);
  vectors?.draw(chapter.floorId,reveal,elapsed);
  const drawHeads=now()-lastHeadDraw>=90||status!=='playing';
  if(drawHeads)lastHeadDraw=now();
  for(const item of active){
   const {path,marker,points}=item;
   mapView.updateState(path,{completeFraction:reveal});
   const p=sample(points,reveal);
   if(mapView.Shapes&&drawHeads){
    if(item.head){mapView.Shapes.remove(item.head);shapes=shapes.filter(s=>s!==item.head);}
    const size=3.5;
    const angle=p.bearing*Math.PI/180,dx=Math.sin(angle),dy=Math.cos(angle);
    const at=(forward,side)=>[p.longitude+(dx*forward+dy*side)*size/109200,p.latitude+(dy*forward-dx*side)*size/111320];
    const ring=[at(.5,0),at(-.6,.48),at(-.3,0),at(-.6,-.48),at(.5,0)];
    const geometry={type:'FeatureCollection',features:[{type:'Feature',properties:{},geometry:{type:'Polygon',coordinates:[ring]}}]};
    item.head=mapView.Shapes.add(geometry,{color:scene.color,opacity:1,height:.25,altitude:1.2,interactive:false,outline:true,outlineColor:'#ffffff',outlineWidth:1},floors.get(p.floorId));
    if(item.head)shapes.push(item.head);
   }
   if(!marker)continue;
   mapView.Markers.setPosition(marker,coordinate(p));
   if(screenMarkers.has(marker))screenMarkers.get(marker).coordinate=p;
   const arrow=(screenMarkers.get(marker)?.element||marker.contentEl)?.querySelector?.('.airport-overview-arrow');
   if(arrow)arrow.style.transform=`rotate(${p.bearing-(mapView.Camera.bearing||0)}deg)`;
  }
  refreshScreenMarkers();
  const bright=Math.floor(elapsed/320)%2===0;
  for(const shape of pulseShapes)mapView.updateState(shape,{color:bright?'#ffcf33':scene.color,opacity:bright?.72:.2});
  for(const o of highlights)mapView.updateState(o,{color:bright?'#ffcf33':scene.color,
   ...(savedColors.get(o)?.topColor!=null?{topColor:bright?'#fff2a5':scene.color}:{})});
 }
 const schedule=()=>{if(status==='playing'&&!phasePending&&frame===null)frame=requestFrame(tick);};
 function tick(time){
  frame=null;if(status!=='playing')return;
  elapsed+=Math.max(0,time-lastTime)*speed;lastTime=time;
  draw();if(now()-lastPublish>150)publish();
  if(elapsed>=scene.chapters[index].duration){
   if(index===scene.chapters.length-1){elapsed=scene.chapters[index].duration;status='complete';restoreColors();publish();return;}
   status='transitioning';publish();const token=epoch;void prepare(index+1,token).catch(error=>{if(token===epoch)fail(error);});return;
  }
  schedule();
 }
 const fail=error=>{
  epoch++;removeEffects();status='error';onState({...getState(),error:`Không phát được mô phỏng: ${error?.message||error}`});
 };
 async function prepare(next,token){
  phasePending=true;
  return enqueue(async()=>{
   if(token!==epoch)return;
   await waitForResume();if(token!==epoch)return;
   const chapter=scene.chapters[next],previousRole=scene.chapters[index]?.role;
   index=next;elapsed=0;publish();
   if(mapView.currentFloor?.id!==chapter.floorId)await mapView.setFloor(chapter.floorId);
   if(token!==epoch)return;
   if(status==='paused')await waitForResume();if(token!==epoch)return;
   do{
    focusInterrupted=false;focusing=true;
    try{await focusCamera(chapter,450);}catch(error){if(!focusInterrupted)throw error;}finally{focusing=false;}
    if(token!==epoch)return;
    await waitForResume();if(token!==epoch)return;
   }while(focusInterrupted);
   restoreColors();
   if(captionMarker){removeMarker(captionMarker);markers=markers.filter(m=>m!==captionMarker);captionMarker=null;}
   // Retain completed gate heads, but replace the main traveling arrow.
   if(previousRole!=='gate-fan'){
    for(const a of active){if(a.marker){removeMarker(a.marker);markers=markers.filter(m=>m!==a.marker);}if(a.head){mapView.Shapes.remove(a.head);shapes=shapes.filter(s=>s!==a.head);}}
   }
   active=[];
   vectors?.setChapter(chapter,scene.color);
   for(const geometry of chapter.polygons||[]){
    const shape=mapView.Shapes?.add({type:'FeatureCollection',features:[{type:'Feature',properties:{},geometry}]},
     {color:'#ffcf33',opacity:.72,altitude:.9,height:.1,interactive:false,outline:false},floors.get(chapter.floorId));
    if(shape){shapes.push(shape);pulseShapes.push(shape);}
   }
   for(const p of chapter.paths){
    if(p.coordinates.length<2)continue;
    if(vectors)continue;
    const points=p.coordinates,path=mapView.Paths.add(points.map(coordinate),{
     color:scene.color,accentColor:'#ffffff',width:1,verticalOffset:.7,
     displayArrowsOnPath:false,animateArrowsOnPath:false,animateDrawing:false,
     smoothingTension:0,smoothingCornerRadius:0,visibleThroughGeometry:true,
    });
    paths.push(path);mapView.updateState(path,{completeFraction:0});
    const marker=mapView.Shapes?null:addMarker(points[0],`<span class="airport-overview-arrow" style="color:${scene.color}" aria-label="Hướng luồng"><svg width="34" height="42" viewBox="0 0 34 42" fill="currentColor"><path d="M17 1 33 20H23V40H11V20H1Z" stroke="white" stroke-width="2" stroke-linejoin="round"/></svg></span>`,
     {interactive:false,rank:'always-visible',placement:'center',dynamicResize:false,occlude:false});
    if(marker)markers.push(marker);active.push({path,marker,points,head:null});
    if(p.gateNo){
     const label=addMarker(points.at(-1),`<span class="airport-overview-gate">${escape(p.gateNo)}</span>`,{interactive:false,rank:'high',placement:'top',dynamicResize:false});markers.push(label);
    }
   }
   for(const id of chapter.highlights||[]){
    const o=objects.get(id);if(!o)continue;
    const state=mapView.getState(o)||{};
    savedColors.set(o,{color:state.color||'#e5e7eb',...(state.topColor!=null?{topColor:state.topColor}:{})});highlights.push(o);
    const geo=o.geoJSON?.geometry||o.geoJSON;
    if(mapView.Shapes&&['Polygon','MultiPolygon'].includes(geo?.type)){
     const shape=mapView.Shapes.add({type:'FeatureCollection',features:[{type:'Feature',properties:{},geometry:geo}]},
      {color:'#ffcf33',opacity:.72,altitude:.9,height:.1,interactive:false,outline:false},floors.get(chapter.floorId));
     if(shape){shapes.push(shape);pulseShapes.push(shape);}
    }
   }
   if(chapter.focus.length&&!['gate-fan','overview','exit-fan'].includes(chapter.role)){
    captionMarker=addMarker(chapter.captionPoint||chapter.focus.at(-1),`<span class="airport-overview-region">${escape(chapter.caption)}</span>`,{interactive:false,rank:'always-visible',placement:'bottom',dynamicResize:false});markers.push(captionMarker);
   }
   phasePending=false;lastTime=now();status=status==='paused'?'paused':'playing';draw();publish();schedule();
  });
 }
 return {
  async start(nextScene){
   if(disposed)throw new Error('Overview controller is disposed');
   const token=++epoch;releaseWaiters();if(!snapshot)snapshot=capture();removeEffects();scene=nextScene;index=0;elapsed=0;status='preparing';publish();
   try{await prepare(0,token);}catch(error){if(token===epoch){fail(error);throw error;}}
  },
  togglePause(){
   if(['playing','transitioning'].includes(status)){
    settleClock();status='paused';if(frame!==null)cancelFrame(frame);frame=null;
    if(focusing&&mapView.Camera.cancelAnimation){focusInterrupted=true;mapView.Camera.cancelAnimation();}
    publish();
   }
   else if(status==='paused'){status='playing';lastTime=now();releaseWaiters();publish();schedule();}
  },
  setSpeed(value){settleClock();if([1,2,4].includes(Number(value)))speed=Number(value);publish();},
  async setView(value){
   if(disposed)return;
   view='2d';const token=epoch;
   const update=async()=>{if(token!==epoch)return;if(scene&&status!=='stopped')await focusCamera(scene.chapters[index],300);else await mapView.Camera.animateTo({center:mapView.Camera.center,zoomLevel:mapView.Camera.zoomLevel,bearing:mapView.Camera.bearing,pitch:view==='2d'?0:45},{duration:300});};
   if(status==='paused'&&phasePending)await update();else await enqueue(update);publish();
  },
  async stop(){
   const token=++epoch;releaseWaiters();removeEffects();phasePending=false;status='stopped';elapsed=0;publish();const saved=snapshot;
   await enqueue(async()=>{
    if(token!==epoch||!saved)return;
    if(saved.floorId&&mapView.currentFloor?.id!==saved.floorId)await mapView.setFloor(saved.floorId);
    if(token!==epoch)return;
    await mapView.Camera.animateTo(saved.camera,{duration:300});if(token===epoch)snapshot=null;
   });
  },
  getState,
  async destroy(){
   if(destroyPromise)return destroyPromise;
   disposed=true;
   destroyPromise=(async()=>{
    try{await this.stop();}finally{
     mapView.off?.('camera-change',refreshScreenMarkers);mapView.off?.('floor-change',refreshScreenMarkers);
     vectors?.destroy();overlay?.remove();overlay=null;
    }
   })();
   return destroyPromise;
  },
 };
}
