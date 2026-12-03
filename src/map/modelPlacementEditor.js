import {Box3} from 'three';
import {GLTFLoader} from 'three/addons/loaders/GLTFLoader.js';
import {transformModelGroup,groupAnchor,groupFootprint,toLocalMeters,fromLocalMeters,fitModelGroup} from './modelGroupTransform.js';

const clone=value=>JSON.parse(JSON.stringify(value));
const fencedSaveError=()=>Object.assign(Error('Không thể lưu model đã bị xóa hoặc đang xóa.'),{fenced:true});

/** Cache transport loads by resolved URL, but retain bounds for every payload URL. */
export function createModelBoundsCache({bounds,resolveUrl,load}){
  const assets=new Map();
  return async model=>{
    const url=resolveUrl(model.url);
    if(!assets.has(url))assets.set(url,Promise.resolve().then(()=>load(url)).catch(error=>{assets.delete(url);throw error;}));
    const value=await assets.get(url);
    bounds.set(model.url,value);
    return value;
  };
}

export function footprintLine(footprint){
  const coordinates=footprint.hull.map(point=>{const c=fromLocalMeters(point,footprint.anchor);return [c.longitude,c.latitude];});
  if(coordinates.length)coordinates.push([...coordinates[0]]);
  return {type:'FeatureCollection',features:[{type:'Feature',geometry:{type:'LineString',coordinates},properties:{}}]};
}

/** Reopen the persisted draft with its original assigned IDs and target floor. */
export function restorePlacementDraft(session,draft){
  if(!Array.isArray(draft?.source)||!draft.source.length||!Array.isArray(draft.ids)||draft.ids.length!==draft.source.length||!draft.floorId){
    throw Error('Bản nháp thiếu ID hoặc tầng đích. Vui lòng tạo lại thao tác đặt model.');
  }
  return session.restore(draft);
}

/** Place a model at the clicked floor. New single models persist at once;
 * copied/moved groups stay editable until the user confirms the preview. */
export async function placeModelAtCoordinate(session,{anchor,floorId},commit=()=>session.commit()){
  const initial=session.state;
  if(!initial)return false;
  await session.update({...floorId?{floorId}:{},anchor});
  const current=session.state;
  if(!current||current.ids.join('\u0000')!==initial.ids.join('\u0000')||current.mode!==initial.mode)return false;
  if(current.mode==='new'&&current.source.length===1){
    if(!current.ready)throw Error(current.error||'Hình xem trước chưa sẵn sàng. Vui lòng thử lại.');
    await commit();
  }
  return true;
}

/** A draft never enters the persistent model registry until explicit confirmation. */
export function createPlacementSession({render,clear,persist,makeId=()=>crypto.randomUUID(),onChange=()=>{}}) {
  let state=null,generation=0,inflight=null,renderRunning=false,pendingRender=null;
  async function drainRenders(){
    renderRunning=true;
    while(pendingRender){
      const job=pendingRender;pendingRender=null;
      try{if(job.token.isCurrent())await render(job.models,job.token);job.waiters.forEach(waiter=>waiter.resolve());}
      catch(error){job.waiters.forEach(waiter=>waiter.reject(error));}
    }
    renderRunning=false;
  }
  const renderLatest=(models,token)=>new Promise((resolve,reject)=>{
    const waiters=pendingRender?.waiters||[];
    waiters.push({resolve,reject});
    pendingRender={models,token,waiters};
    if(!renderRunning)void drainRenders();
  });
  const notify=()=>onChange(state?{...state,models:clone(state.models)}:null);
  const api={
    get active(){return Boolean(state);},
    get busy(){return Boolean(inflight);},
    get state(){return state?clone(state):null;},
    start({models,mode='copy',floorId,ids,values={}}){
      if(inflight)return Promise.reject(Error('Đang lưu phiên hiện tại. Hãy chờ lưu xong.'));
      if(api.cancel()===false)return Promise.reject(Error('Cần xác nhận lưu phiên trước bằng Thử lưu lại trước khi tạo thao tác mới.'));
      const source=clone(models);const assignedIds=ids?clone(ids):source.map(m=>mode==='move'?m.uuid:makeId(m));
      if(assignedIds.length!==source.length||new Set(assignedIds).size!==source.length)throw Error('Danh sách model nháp không hợp lệ.');
      state={mode,source,ids:assignedIds,floorId,anchor:groupAnchor(source),angleDegrees:0,scaleFactor:1,...values,models:[],ready:false,error:null,failedModels:null};
      return api.update({});
    },
    restore(draft){return api.start({models:draft.source,mode:draft.mode,floorId:draft.floorId,ids:draft.ids,
      values:{anchor:draft.anchor,pivot:draft.pivot,angleDegrees:draft.angleDegrees,scaleFactor:draft.scaleFactor,nameOverride:draft.nameOverride}});},
    async update(values){
      if(!state||inflight)return;
      Object.assign(state,values,{ready:false,error:null});
      const current=state,token=++generation;
      current.models=transformModelGroup(current.source,current).map((m,i)=>({...m,uuid:current.ids[i],floorId:current.floorId,
        ...(current.nameOverride?.trim()?{name:current.source.length===1?current.nameOverride.trim():`${current.nameOverride.trim()} ${i+1}`} : {}),
        ...(current.mode==='move'?{}:{revision:undefined})}));
      notify();
      try {
        await renderLatest(clone(current.models),{isCurrent:()=>state===current&&generation===token});
        if(state===current&&generation===token){current.ready=true;notify();}
      } catch(error){if(state===current&&generation===token){current.error=error.message;notify();}throw error;}
    },
    commit(){
      if(inflight)return inflight;
      if(!state?.ready)return Promise.reject(Error('Hãy chờ tải xong hình xem trước.'));
      const current=state;
      // persist is invoked synchronously: no debounce or unload dependency.
      let request,attempt=clone(current.models);
      const latest=clone(current.models);
      try{
        if(current.failedModels&&JSON.stringify(current.failedModels)!==JSON.stringify(latest)){
          attempt=clone(current.failedModels);
          request=Promise.resolve(persist(attempt)).then(result=>{if(result===false)throw fencedSaveError();attempt=latest;return persist(latest);});
        }else request=persist(latest);
      }catch(error){current.error=error.message;current.failedModels=clone(attempt);notify();return Promise.reject(error);}
      inflight=Promise.resolve(request).then(result=>{if(result===false)throw fencedSaveError();if(state===current){generation++;clear();state=null;notify();}return result;})
        .catch(error=>{if(state===current){current.error=error.message;current.failedModels=error.fenced?null:clone(attempt);notify();}throw error;})
        .finally(()=>{inflight=null;notify();});
      notify();return inflight;
    },
    cancel(){if(inflight||state?.failedModels)return false;generation++;clear();state=null;notify();return true;}
  };
  return api;
}

/**
 * @typedef {'new' | 'copy' | 'move'} ModelPlacementMode
 * @typedef {readonly number[] | {x: number, y: number, z: number}} ModelPlacementVector
 * @typedef {{
 *   uuid: string, url: string, latitude: number, longitude: number,
 *   name?: string, desc?: string, floorId?: string, rotation?: ModelPlacementVector,
 *   scale?: ModelPlacementVector, elevation?: number | null, revision?: number | null,
 *   displayWebsite?: number | boolean, thumb?: string,
 * }} ModelPlacementSource
 * @typedef {Omit<ModelPlacementSource, 'rotation' | 'scale' | 'elevation' | 'floorId'> & {
 *   rotation: number[], scale: number[], elevation: number, floorId: string,
 * }} ModelPlacementRecord
 */

/**
 * Public Mappedin APIs only: position/rotation/scale updates reuse preview instances.
 * @template Result
 * @param {{
 *   mapView: Pick<import('@mappedin/mappedin-js').MapView,
 *     'Models' | 'Shapes' | 'createCoordinate' | 'createCoordinateFromScreenCoordinate' |
 *     'currentFloor' | 'on' | 'updateState'>,
 *   mapElement: HTMLElement,
 *   resolveUrl: (url: string) => string,
 *   persist: (records: ModelPlacementRecord[]) => Result | PromiseLike<Result>,
 *   makeId: (model: ModelPlacementSource) => string,
 *   onActive?: (active: boolean) => void,
 *   onCommitted?: (result: Exclude<Awaited<Result>, false>) => void,
 *   isAllowed?: (models: readonly ModelPlacementSource[], mode: ModelPlacementMode) => boolean,
 *   storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null,
 * }} options
 */
export function createModelPlacementEditor({mapView,mapElement,resolveUrl,persist,makeId,onActive=()=>{},onCommitted=()=>{},isAllowed=()=>true,storage=globalThis.localStorage}) {
  const doc=mapElement.ownerDocument;
  const view=doc.defaultView||globalThis;
  const bounds=new Map();
  const loader=new GLTFLoader();
  let ghosts=[],outline=null,drawVersion=0,lastModels=[],frozen=false,alignPoints=null,areaPoints=null,showDraftNotice=false,draftNotice=null;
  let scheduled=null,pointer=null,hoverVersion=0,dragging=false,pointerOrigin=null,suppressDragClick=false;
  const dragWaiters=[];
  const resumeDraws=()=>dragWaiters.splice(0).forEach(resolve=>resolve());
  const waitForDrag=async token=>{while(dragging&&token.isCurrent())await new Promise(resolve=>dragWaiters.push(resolve));};
  let draftTimer=null,pendingDraft=null,wasActive=false;
  function discardHover(){
    hoverVersion++;
    if(scheduled!==null)view.cancelAnimationFrame(scheduled);
    scheduled=null;pointer=null;
  }
  const panel=doc.createElement('section');panel.id='model-placement-editor';panel.className='model-placement-editor';panel.hidden=true;
  panel.setAttribute('aria-label','Đặt và căn chỉnh model 3D');
  panel.innerHTML=`<header><strong id="model-editor-title">Đặt model 3D</strong><span id="model-editor-count"></span></header>
    <p id="model-editor-hint">Di chuyển chuột để xem trước. Click sàn để cố định vị trí nháp.</p>
    <label>Tên model / nhóm<input id="model-editor-name" type="text" maxlength="180" placeholder="Giữ tên gốc"></label>
    <div class="model-editor-fields">
      <label>Góc xoay (°)<input id="model-editor-angle" type="number" step="1" value="0"></label>
      <label>Bắt góc<select id="model-editor-snap"><option value="1">1°</option><option value="5">5°</option><option value="15">15°</option><option value="90">90°</option></select></label>
      <label>Tỷ lệ (%)<input id="model-editor-scale" type="number" min="1" step="1" value="100"></label>
      <label>Bước dịch (m)<input id="model-editor-step" type="number" min="0.01" step="0.01" value="0.1"></label>
      <label>Tâm xoay<select id="model-editor-pivot"><option value="center">Tâm nhóm</option><option value="first">Model đầu tiên</option></select></label>
      <div class="model-editor-nudges"><button type="button" data-nudge="up" title="Dịch lên">↑</button><button type="button" data-nudge="left" title="Dịch trái">←</button><button type="button" data-nudge="down" title="Dịch xuống">↓</button><button type="button" data-nudge="right" title="Dịch phải">→</button></div>
    </div>
    <p id="model-editor-size" aria-live="polite">Đang tải hình xem trước…</p>
    <details><summary>Căn vào khu vực</summary><div class="model-editor-fields">
      <label>Rộng khu vực (m)<input id="model-editor-width" type="number" min="0.01" step="0.1"></label>
      <label>Dài khu vực (m)<input id="model-editor-length" type="number" min="0.01" step="0.1"></label></div>
      <label class="model-editor-check"><input id="model-editor-allow-scale" type="checkbox">Cho phép thu phóng đồng đều</label>
      <div class="model-editor-actions"><button id="model-editor-region" type="button">Chọn 2 góc khu vực</button><button id="model-editor-align" type="button">Lấy hướng qua 2 điểm</button><button id="model-editor-fit" type="button">Căn vừa khu vực</button></div>
    </details>
    <p id="model-editor-error" role="alert"></p>
    <div class="model-editor-actions"><button id="model-editor-follow" type="button">Chọn lại vị trí</button><button id="model-editor-cancel" type="button">Hủy (Esc / chuột phải)</button><button id="model-editor-place" type="button" class="primary">Đặt & lưu ngay</button></div>`;
  doc.body.appendChild(panel);
  const el=id=>panel.querySelector(`#model-editor-${id}`);
  const error=message=>{el('error').textContent=message||'';};
  const floor=()=>mapView.currentFloor;
  function removePreview(){discardHover();resumeDraws();drawVersion++;ghosts.forEach(g=>{try{mapView.Models.remove(g.instance);}catch{}});ghosts=[];if(outline){try{mapView.Shapes.remove(outline);}catch{}outline=null;}}
  const loadBounds=createModelBoundsCache({bounds,resolveUrl,load:async url=>{
      const gltf=await loader.loadAsync(url);
      const box=new Box3().setFromObject(gltf.scene);
      if(box.isEmpty())throw Error('Model không có hình học để đo kích thước.');
      return {min:box.min.toArray(),max:box.max.toArray()};
  }});
  async function draw(models,token){
    const version=++drawVersion;
    await waitForDrag(token);
    if(!token.isCurrent()||version!==drawVersion)return;
    await Promise.all(models.map(loadBounds));
    await waitForDrag(token);
    if(!token.isCurrent()||version!==drawVersion)return;
    const targetFloor=floor();
    for(let i=0;i<models.length;i++){
      if(!token.isCurrent()||version!==drawVersion)return;
      const m=models[i],coord=mapView.createCoordinate(m.latitude,m.longitude,targetFloor);
      const previous=ghosts[i];
      if(previous&&previous.url===m.url&&previous.floorId===m.floorId){
        mapView.updateState(previous.instance,{position:coord,rotation:m.rotation,scale:m.scale,verticalOffset:m.elevation||0});
      }else{
        const instance=await mapView.Models.add(coord,resolveUrl(m.url),{interactive:false,rotation:m.rotation,scale:m.scale,verticalOffset:m.elevation||0,opacity:0.65});
        await waitForDrag(token);
        if(!token.isCurrent()||version!==drawVersion){mapView.Models.remove(instance);return;}
        if(previous)mapView.Models.remove(previous.instance);
        ghosts[i]={instance,url:m.url,floorId:m.floorId};
      }
    }
    while(ghosts.length>models.length)mapView.Models.remove(ghosts.pop().instance);
    if(!token.isCurrent()||version!==drawVersion)return;
    lastModels=models;
    const footprint=groupFootprint(models,bounds);
    el('size').textContent=`${footprint.width.toFixed(2)} m × ${footprint.length.toFixed(2)} m · cao ${footprint.height.toFixed(2)} m`;
    if(outline){mapView.Shapes.remove(outline);outline=null;}
    if(footprint.hull?.length){
      outline=mapView.Shapes.add(footprintLine(footprint),{color:'#085ebb',width:3},targetFloor);
    }
  }
  function flushDraft(force=false){
    if(draftTimer!==null)view.clearTimeout(draftTimer);
    draftTimer=null;
    if(!pendingDraft||(!force&&dragging))return;
    try{storage?.setItem('admin-model-placement-draft-v1',JSON.stringify({version:1,at:Date.now(),...pendingDraft}));}catch{}
    pendingDraft=null;
  }
  function remember(state){
    if(!storage)return;
    pendingDraft=state;
    if(!state){
      if(draftTimer!==null)view.clearTimeout(draftTimer);
      draftTimer=null;
      try{storage.removeItem('admin-model-placement-draft-v1');}catch{}
    }else if(!dragging&&draftTimer===null){draftTimer=view.setTimeout(()=>flushDraft(),300);}
  }
  const session=createPlacementSession({render:draw,clear:removePreview,makeId,persist,onChange:state=>{
    panel.hidden=!state;
    if(Boolean(state)!==wasActive){wasActive=Boolean(state);onActive(wasActive);}
    if(!state){remember(null);draftNotice?.remove();draftNotice=null;return;}
    el('count').textContent=`${state.models.length} model`;
    el('title').textContent=state.mode==='move'?'Di chuyển / xoay model':state.mode==='new'?'Đặt model mới':'Sao chép model';
    el('place').disabled=!state.ready||session.busy;
    el('cancel').disabled=session.busy||Boolean(state.failedModels);
    el('place').textContent=session.busy?'Đang lưu…':'Đặt & lưu ngay';
    if(!state.ready)el('size').textContent='Đang tải hình xem trước…';
    error(state.failedModels?`${state.error||'Chưa xác nhận lưu.'} Nhấn Đặt & lưu ngay để xác nhận lại cùng giao dịch trước khi hủy hoặc tạo thao tác mới.`:state.error);remember(state);
  }});
  const update=values=>{discardHover();return session.update(values).catch(e=>error(e.message));};
  /** @returns {Promise<Exclude<Awaited<Result>, false>>} */
  const commit=()=>session.commit().then(result=>{frozen=false;onCommitted(result);return result;}).catch(e=>{error(e.message);throw e;});
  el('place').addEventListener('click',()=>{commit().catch(()=>{});});
  el('cancel').addEventListener('click',()=>session.cancel());
  el('follow').addEventListener('click',()=>{frozen=false;el('hint').textContent='Di chuyển chuột rồi click sàn để cố định vị trí nháp.';});
  el('angle').addEventListener('input',()=>{
    const step=Number(el('snap').value),angle=Math.round(Number(el('angle').value)/step)*step;
    update({angleDegrees:angle});
  });
  el('scale').addEventListener('input',()=>{const scaleFactor=Number(el('scale').value)/100;if(scaleFactor>0)update({scaleFactor});});
  el('name').addEventListener('input',()=>update({nameOverride:el('name').value}));
  el('pivot').addEventListener('change',()=>{const s=session.state;if(s)update({pivot:el('pivot').value==='first'?{latitude:s.source[0].latitude,longitude:s.source[0].longitude}:undefined});});
  panel.querySelectorAll('[data-nudge]').forEach(button=>button.addEventListener('click',()=>{
    const s=session.state;if(!s)return;frozen=true;
    const distance=Math.max(0.01,Number(el('step').value)||0.1),d=button.dataset.nudge;
    update({anchor:fromLocalMeters({x:d==='left'?-distance:d==='right'?distance:0,y:d==='down'?-distance:d==='up'?distance:0},s.anchor)});
  }));
  el('align').addEventListener('click',()=>{alignPoints=[];areaPoints=null;el('hint').textContent='Click hai điểm trên sàn để lấy hướng căn chỉnh.';});
  el('region').addEventListener('click',()=>{areaPoints=[];alignPoints=null;el('hint').textContent='Click hai góc đối diện của khu vực cần đặt.';});
  el('fit').addEventListener('click',()=>{
    const s=session.state;if(!s?.ready)return;
    try{
      const fit=fitModelGroup(s.source,bounds,{anchor:s.anchor,pivot:s.pivot,angleDegrees:s.angleDegrees,width:Number(el('width').value)||undefined,length:Number(el('length').value)||undefined,allowScale:el('allow-scale').checked});
      if(!fit.fits){error('Nhóm vượt kích thước khu vực. Giữ kích thước thật hoặc chủ động cho phép thu phóng.');return;}
      const base=transformModelGroup(s.source,{anchor:s.anchor,pivot:s.pivot,angleDegrees:s.angleDegrees,scaleFactor:fit.scaleFactor});
      const shift=toLocalMeters(fit.models[0],base[0]);
      el('scale').value=String(fit.scaleFactor*100);update({scaleFactor:fit.scaleFactor,anchor:fromLocalMeters(shift,s.anchor)});
    }catch(e){error(e.message);}
  });
  const isTyping=target=>target?.closest?.('input,textarea,select,[contenteditable="true"]');
  function cancelEvent(event){if(!session.active||session.busy)return;event.preventDefault();event.stopPropagation();session.cancel();}
  mapElement.addEventListener('contextmenu',cancelEvent,true);
  doc.addEventListener('keydown',event=>{
    if(!session.active)return;
    if(event.key==='Escape')cancelEvent(event);
    if(isTyping(event.target))return;
    if(event.key==='Enter'){event.preventDefault();commit().catch(()=>{});}
  },true);
  // Pointer presses belong to camera gestures until released, never preview follow.
  mapElement.addEventListener('pointerdown',event=>{
    discardHover();dragging=true;suppressDragClick=false;
    pointerOrigin={x:event.clientX,y:event.clientY};
    if(draftTimer!==null)view.clearTimeout(draftTimer);
    draftTimer=null;
  },true);
  const releasePointer=()=>{dragging=false;pointerOrigin=null;resumeDraws();if(pendingDraft)remember(pendingDraft);};
  doc.addEventListener('pointerup',releasePointer,true);
  doc.addEventListener('pointercancel',()=>{suppressDragClick=true;discardHover();releasePointer();},true);
  view.addEventListener('blur',()=>{suppressDragClick=true;discardHover();releasePointer();});
  view.addEventListener('beforeunload',()=>{if(session.active)pendingDraft=session.state;flushDraft(true);});
  // DOM pointer coordinates are relative to the canvas container, including sidebar offset.
  mapElement.addEventListener('pointermove',event=>{
    if(event.buttons>0||dragging){
      dragging=true;
      if(draftTimer!==null)view.clearTimeout(draftTimer);
      draftTimer=null;
      if(!pointerOrigin||Math.hypot(event.clientX-pointerOrigin.x,event.clientY-pointerOrigin.y)>4)suppressDragClick=true;
      discardHover();return;
    }
    if(!session.active||frozen||alignPoints||areaPoints||session.busy)return;
    pointer={x:event.clientX,y:event.clientY};if(scheduled!==null)return;
    const version=hoverVersion;
    scheduled=view.requestAnimationFrame(()=>{scheduled=null;if(version!==hoverVersion||!pointer||dragging||!session.active||frozen||alignPoints||areaPoints||session.busy)return;
      const rect=mapElement.getBoundingClientRect();
      const coord=mapView.createCoordinateFromScreenCoordinate(pointer.x-rect.left,pointer.y-rect.top,floor());
      if(coord)session.update({anchor:{latitude:coord.latitude,longitude:coord.longitude},floorId:floor().id}).catch(e=>error(e.message));
    });
  });
  mapView.on('floor-change',()=>{if(session.active&&!session.busy)update({floorId:floor().id});});
  return {
    get active(){return session.active;},get busy(){return session.busy;},get state(){return session.state;},
    /** @param {{models: readonly ModelPlacementSource[], mode?: ModelPlacementMode, floorId?: string}} options */
    async start({models,mode='copy',floorId=floor().id}){
      if(session.busy||session.state?.failedModels)throw Error('Cần xác nhận lưu phiên trước trước khi tạo thao tác mới.');
      if(!isAllowed(models,mode))return;
      frozen=mode==='move';alignPoints=null;areaPoints=null;lastModels=[];
      el('angle').value='0';el('scale').value='100';el('pivot').value='center';el('name').value=models.length===1?models[0].name||'':'';
      el('hint').textContent='Di chuyển chuột để xem trước. Click sàn cố định nháp, rồi Đặt & lưu ngay.';
      await session.start({models,mode,floorId});
    },
    /** @param {{coordinate?: {latitude: number, longitude: number} | null}} event */
    async handleMapClick(event){
      if(!session.active)return false;
      if(dragging||suppressDragClick)return true;
      discardHover();
      const c=event.coordinate;if(!c)return true;
      const coordinate={latitude:c.latitude,longitude:c.longitude};
      if(alignPoints){
        alignPoints.push(coordinate);
        if(alignPoints.length===2){const d=toLocalMeters(alignPoints[1],alignPoints[0]);const angle=Math.atan2(d.y,d.x)*180/Math.PI;el('angle').value=String(angle);alignPoints=null;frozen=true;await update({angleDegrees:angle});}
        return true;
      }
      if(areaPoints){
        areaPoints.push(coordinate);
        if(areaPoints.length===2){const d=toLocalMeters(areaPoints[1],areaPoints[0]);el('width').value=Math.abs(d.x).toFixed(2);el('length').value=Math.abs(d.y).toFixed(2);const anchor=fromLocalMeters({x:d.x/2,y:d.y/2},areaPoints[0]);areaPoints=null;frozen=true;await update({anchor});}
        return true;
      }
      frozen=true;
      try{
        await placeModelAtCoordinate(session,{anchor:coordinate,floorId:floor().id},commit);
        if(session.active)el('hint').textContent='Vị trí nháp đã cố định. Căn chỉnh rồi nhấn Đặt & lưu ngay (Enter).';
      }catch(e){error(e.message||'Không thể lưu model. Vui lòng thử lại.');}
      return true;
    },
    cancel:()=>session.cancel(),commit,
    restoreDraft(){
      if(showDraftNotice)return;showDraftNotice=true;
      try{const draft=JSON.parse(storage?.getItem('admin-model-placement-draft-v1')||'null');if(draft?.version!==1||!draft.source?.length)return;
        const notice=doc.createElement('button');draftNotice=notice;notice.className='model-editor-draft-notice';notice.textContent='Có bản đặt nháp chưa lưu — mở lại';
        notice.onclick=async()=>{
          if(!isAllowed(draft.source,draft.mode))return;
          if(draft.floorId!==floor().id){notice.textContent='Hãy chuyển về tầng của bản nháp rồi nhấn mở lại';return;}
          try{
            await restorePlacementDraft(session,draft);
            frozen=true;alignPoints=null;areaPoints=null;
            el('angle').value=String(draft.angleDegrees??0);
            el('scale').value=String((draft.scaleFactor??1)*100);
            el('name').value=draft.nameOverride??'';
            el('pivot').value=draft.pivot?'first':'center';
            el('hint').textContent='Đã khôi phục bản nháp cùng ID và tầng đích. Kiểm tra vị trí rồi nhấn Đặt & lưu ngay.';
            notice.remove();
          }catch(e){notice.textContent=e.message||'Không mở được bản nháp';}
        };
        doc.body.appendChild(notice);
      }catch{}
    }
  };
}
