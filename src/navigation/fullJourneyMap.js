import {
  normalizeJourneyCoordinate, normalizeJourneyCoordinates, getIndoorHandoff, getJourneyConnection,
  resolveJourneyOutdoorEndpoint, searchJourneyOutdoorPlaces, requestJourneyRoadRoute,
  JOURNEY_TRAVEL_MODES, validateJourneyTravelMode,
} from './fullJourneyRouting.js';
import {alignRoadDisplay} from './roadDisplayAlignment.js';
import {journeyIcon} from '../ui/journeyIcons.js';
import {createArrivalAirArcOverlay} from '../map/arrivalAirArcOverlay.js';
import {createJourneyMapLayers} from './journeyMapLayers.js';
import {groupIndoorJourneyLegs} from './indoorJourneyGuidance.js';

/**
 * @typedef {import('./fullJourneyRouting.js').JourneyPoint} JourneyPoint
 * @typedef {import('./fullJourneyRouting.js').JourneyPointInput} JourneyPointInput
 * @typedef {import('./fullJourneyRouting.js').JourneyDisplayMode} JourneyDisplayMode
 * @typedef {import('./fullJourneyRouting.js').JourneyTravelMode} JourneyTravelMode
 * @typedef {{isCurrent: () => boolean}} JourneyDisplayGuard
 * @typedef {{kind: import('./fullJourneyRouting.js').JourneyLegKind, coordinates?: readonly JourneyPointInput[],
 *   instructions?: readonly unknown[], directions?: Partial<import('./unifiedJourneyRouting.js').JourneyDirections>,
 *   from?: object, to?: object, distanceMeters?: number|null, durationSeconds?: number|null,
 *   durationEstimated?: boolean, gapMeters?: number, reason?: string, travelMode?: JourneyTravelMode|'airplane',
 *   geometrySource?: string, geometrySegments?: readonly (readonly JourneyPoint[])[], visualArc?: boolean,
 *   trafficSegments?: readonly {coordinates: readonly JourneyPointInput[], category?: string|null,
 *     magnitudeOfDelay?: number|null, delaySeconds?: number|null}[]}} JourneyDisplayLeg
 * @typedef {{legs: JourneyDisplayLeg[], coordinates?: readonly (JourneyPointInput|null|undefined)[],
 *   gaps?: readonly JourneyDisplayLeg[], connected?: boolean, travelMode?: JourneyTravelMode,
 *   hasOutdoor?: boolean, hasIndoor?: boolean, hasUnroutedGaps?: boolean,
 *   hasEstimatedDuration?: boolean, hasUnknownDuration?: boolean,
 *   totalDistanceMeters?: number|null, knownDistanceMeters?: number|null,
 *   totalDurationSeconds?: number|null, knownDurationSeconds?: number|null}} DisplayJourney
 * @typedef {{direction: import('./fullJourneyRouting.js').JourneyDirection, roadBoundary: JourneyPoint,
 *   handoff: JourneyPoint, signal: AbortSignal}} DisplayConnectorRequest
 * @typedef {{legIndex: number, instructionIndex: number}} JourneyStepIndex
 * @typedef {Omit<JourneyDisplayLeg, 'coordinates'|'instructions'> & {coordinates: JourneyPoint[],
 *   instructions: {text: string, point: JourneyPoint|null, distanceFromPreviousMeters?: number}[]}} RenderedJourneyLeg
 * @typedef {{
 *   phase: 'idle'|'awaiting-endpoint'|'loading'|'rendering'|'ready'|'partial'|'error',
 *   mode: JourneyDisplayMode, travelMode: JourneyTravelMode, requestedTravelMode: JourneyTravelMode,
 *   journey: DisplayJourney|null, legs: RenderedJourneyLeg[], coordinates?: JourneyPoint[],
 *   indoorCoordinates: JourneyPoint[], connectorCoordinates: JourneyPoint[], gapMeters: number|null,
 *   road: Awaited<ReturnType<typeof requestJourneyRoadRoute>>|null,
 *   hasOutdoor: boolean, hasIndoor: boolean, selectedJourneyStep: JourneyStepIndex|null,
 *   selectedInstructionIndex?: number|null, direction?: import('./fullJourneyRouting.js').JourneyDirection,
 *   flightLabel?: string, warning?: string, indoorDistanceMeters?: number, roadAllowed?: boolean,
 *   connectionConnected?: boolean, renderFailure?: boolean, isCurrent?: () => boolean,
 *   routeEndpoint?: string|(JourneyPointInput & {label?: string}),
 *   outdoorEndpoint?: JourneyPoint & {label: string},
 *   totalDistanceMeters?: number|null, totalDurationSeconds?: number|null, knownDurationSeconds?: number|null,
 *   onModeChange?: (mode: JourneyDisplayMode) => void,
 *   onStepSelect?: (step: JourneyStepIndex, snapshot: JourneyMapSnapshot) => void,
 *   onTravelModeChange?: (mode: JourneyTravelMode, guard: JourneyDisplayGuard & {journey: DisplayJourney}) =>
 *     void|PromiseLike<void>,
 *   onPreview?: (snapshot: JourneyMapSnapshot) => unknown
 * }} JourneyMapState
 * @typedef {JourneyMapState & {airArc: ReturnType<ReturnType<typeof createArrivalAirArcOverlay>['getState']>}} JourneyMapSnapshot
 */

const SOURCE='full-journey-road';
const LAYERS=['full-journey-road-line','full-journey-connector-line','full-journey-endpoints','full-journey-traffic-line','full-journey-air-line'];
/** @returns {JourneyMapState} */
const initialState=()=>({phase:'idle',indoorCoordinates:[],road:null,connectorCoordinates:[],gapMeters:null,
  journey:null,legs:[],mode:'all',hasOutdoor:false,hasIndoor:false,selectedJourneyStep:null,
  travelMode:'car',requestedTravelMode:'car'});
const travelLabels={pedestrian:'Đi bộ',motorcycle:'Xe máy',car:'Ô tô'};
const summaryLabels={
  vi:{all:'Các chặng đã có tuyến',indoor:'Trong nhà ga',road:'Ngoài nhà ga',known:'Phần có dữ liệu',estimated:'Ước tính',
    hour:'giờ',minute:'phút',handoff:'Chưa xác minh đường nối giữa điểm dừng xe và nhà ga',straight:'đường chim bay',
    excluded:'Không tính đoạn này vào tổng hoặc bản xem trước.'},
  en:{all:'Routed sections only',indoor:'Indoor only',road:'Outdoor only',known:'Known portions',estimated:'Estimated',
    hour:'h',minute:'min',handoff:'Unverified connection between the road and terminal',straight:'straight-line distance',
    excluded:'Excluded from totals and preview.'},
  zh:{all:'仅已规划路段',indoor:'仅航站楼内',road:'仅航站楼外',known:'已知部分',estimated:'预计',
    hour:'小时',minute:'分钟',handoff:'道路与航站楼之间的路线尚未核实',straight:'直线距离',excluded:'此段不计入总计和预览。'},
  ja:{all:'経路がある区間のみ',indoor:'ターミナル内のみ',road:'ターミナル外のみ',known:'判明している区間',estimated:'概算',
    hour:'時間',minute:'分',handoff:'道路とターミナルを結ぶ経路は未確認です',straight:'直線距離',excluded:'この区間は合計とプレビューに含まれません。'},
  ko:{all:'경로가 있는 구간만',indoor:'터미널 내부만',road:'터미널 외부만',known:'확인된 구간',estimated:'예상',
    hour:'시간',minute:'분',handoff:'도로와 터미널 사이의 연결 경로가 확인되지 않았습니다',straight:'직선거리',excluded:'합계와 미리보기에서 제외됩니다.'},
};
const pointFeature=(coordinate,kind,extra={})=>({type:'Feature',properties:{kind,...extra},geometry:{type:'Point',coordinates:[coordinate.longitude,coordinate.latitude]}});
const lineFeature=(coordinates,kind)=>({type:'Feature',properties:{kind},geometry:{type:'LineString',coordinates:coordinates.map(p=>[p.longitude,p.latitude])}});
// These are Calculate Route delay magnitudes, independent of the network flow
// tiles' speed-ratio legend. Blue route geometry makes no claim about traffic.
const trafficColors={1:'#eab308',2:'#f97316',3:'#dc2626',4:'#991b1b'};
function trafficFeatures(road,legIndex){
  const features=[];
  for(const section of Array.isArray(road.trafficSegments)?road.trafficSegments:[]){
    if(!section)continue;
    const magnitude=Number.isInteger(section.magnitudeOfDelay)?section.magnitudeOfDelay:null;
    const knownMagnitude=Object.hasOwn(trafficColors,magnitude);
    const delayed=Number.isFinite(section.delaySeconds)&&section.delaySeconds>0;
    if(!knownMagnitude&&!delayed&&section.category!=='JAM')continue;
    // Never slice indices against the cleaned route: the routing adapter already
    // resolves provider indices to their ORIGINAL observed section coordinates.
    let coordinates;
    try{coordinates=normalizeJourneyCoordinates(section.coordinates);}catch{continue;}
    if(coordinates.length<2)continue;
    const feature=lineFeature(coordinates,'road-traffic');
    Object.assign(feature.properties,{trafficColor:knownMagnitude?trafficColors[magnitude]:'#d97706',
      magnitudeOfDelay:knownMagnitude?magnitude:null,
      ...(Number.isFinite(section.delaySeconds)&&section.delaySeconds>=0?{delaySeconds:section.delaySeconds}:{}),
      ...(Number.isInteger(legIndex)?{legIndex}:{}),
    });
    features.push(feature);
  }
  return features;
}

/**
 * Uses the existing Mappedin MapView; indoor geometry stays in native Navigation.
 * @param {{
 *   mapView?: Pick<import('@mappedin/mappedin-js').MapView, 'Outdoor'|'Camera'|'on'|'off'>,
 *   shell?: HTMLElement|null, statusElement?: HTMLElement|null, routeApiKey?: string,
 *   resolveConnector?: (request: DisplayConnectorRequest) =>
 *     readonly JourneyPointInput[]|null|undefined|PromiseLike<readonly JourneyPointInput[]|null|undefined>,
 *   focusCoordinates?: (coordinates: JourneyPoint[],
 *     mode: JourneyDisplayMode|'gap'|'road-step'|'indoor-step', guard: JourneyDisplayGuard) => void|PromiseLike<void>,
 *   fetchImpl?: typeof fetch, geolocation?: Geolocation, requestTimeoutMs?: number,
 *   connectorTimeoutMs?: number, suggestionDelayMs?: number, roadBasemapFactory?: typeof createJourneyMapLayers,
 *   routingTileTemplate?: string, nativeRoadDisplay?: boolean
 * }} [options]
 */
export function createFullJourneyMapController({
  mapView,shell,statusElement,routeApiKey='',resolveConnector,focusCoordinates,
  fetchImpl=globalThis.fetch?.bind(globalThis),geolocation=globalThis.navigator?.geolocation,
  requestTimeoutMs=25000,connectorTimeoutMs=2500,suggestionDelayMs=300,
  roadBasemapFactory=createJourneyMapLayers, routingTileTemplate, nativeRoadDisplay=true,
}={}) {
  if(!mapView?.Outdoor) throw new Error('MISSING_MAPPEDIN_MAP');
  const airArcs=createArrivalAirArcOverlay({mapView});
  let state=initialState(),epoch=0,pending=null,syncing=false,boundMap=null,disposed=false;
  let roadBasemapWanted=false,roadCredits=null;
  let alignmentTimer=null,renderedDisplayData=null,alignmentRoadKey=null;
  const alignmentCache=new Map();
  // Tile readiness and camera changes can expose a new native road graph.
  function refreshNativeRoads(event){
    if(event?.sourceId&&event.sourceId!=='osm')return;
    if(!nativeRoadDisplay||!validSnapshot())return;
    clearTimeout(alignmentTimer);alignmentTimer=setTimeout(()=>{alignmentTimer=null;syncLayers();},100);
  }
  function alignDisplay(data,map){
    if(!nativeRoadDisplay||!map.querySourceFeatures)return data;
    let roads;try{roads=map.querySourceFeatures('osm',{sourceLayer:'transportation'});}catch{return data;}
    const roadKey=JSON.stringify(roads.map(f=>({geometry:f.geometry,properties:f.properties})));
    if(roadKey!==alignmentRoadKey){alignmentRoadKey=roadKey;alignmentCache.clear();}
    return {...data,features:data.features.map(feature=>{
      if(!['road','road-traffic'].includes(feature.properties.kind))return feature;
      const key=JSON.stringify(feature.geometry.coordinates);
      let coordinates=alignmentCache.get(key);
      if(!coordinates){coordinates=alignRoadDisplay(feature.geometry.coordinates,roads);if(alignmentCache.size>=32)alignmentCache.clear();alignmentCache.set(key,coordinates);}
      return {...feature,geometry:{...feature.geometry,coordinates}};
    })};
  }
  // Production routing tiles use the backend relay and native image decoding.
  // Keep the bounded probe timeout for optional direct-provider integrations.
  const roadBasemap=roadBasemapFactory({mapView,apiKey:routeApiKey,fetchImpl,
    requestTimeoutMs:25000,routingTileTemplate,onStatus:updateRoadCredits});
  function syncRoadVisibility(layerState){
    const map=mapView?.Outdoor?.map;if(typeof map?.setLayoutProperty!=='function')return;
    // Do not present TomTom geometry against incompatible streets after a
    // permanent provider failure. Keep the computed journey for a later retry.
    const visibility=roadBasemapWanted&&layerState.basemap!=='routing'&&layerState.basemapStatus==='unavailable'?'none':'visible';
    for(const id of [LAYERS[0],LAYERS[3]]){
      if(map.getLayer(id)&&map.getLayoutProperty?.(id,'visibility')!==visibility)
        map.setLayoutProperty(id,'visibility',visibility);
    }
  }
  function updateRoadCredits(layerState){
    syncRoadVisibility(layerState);
    const doc=shell?.ownerDocument||globalThis.document;
    if(!doc?.createElement)return;
    if(!roadCredits){
      const host=doc.getElementById?.('mappedin-map');if(!host)return;
      roadCredits=doc.createElement('div');roadCredits.className='journey-road-source-credit';
      Object.assign(roadCredits.style,{position:'absolute',left:'12px',bottom:'12px',zIndex:'10',fontSize:'11px',padding:'3px 7px',background:'rgba(255,255,255,.94)',borderRadius:'4px',maxWidth:'calc(100% - 80px)'});
      host.append(roadCredits);
    }
    roadCredits.replaceChildren();roadCredits.hidden=!roadBasemapWanted;
    if(!roadBasemapWanted)return;
    if(layerState.basemap==='routing'){
      const link=doc.createElement('a');link.href='https://www.tomtom.com/legal/';link.textContent='© TomTom';roadCredits.append(link);
      if(layerState.basemapStatus==='loading')roadCredits.append(doc.createTextNode(' · Đang tải bản đồ…'));
      if(layerState.basemapStatus==='unavailable')roadCredits.append(doc.createTextNode(' · Chưa tải đủ bản đồ. Hãy thử lại hành trình.'));
    }else if(layerState.basemapStatus==='unavailable')roadCredits.textContent='Chưa tải được bản đồ đường phố TomTom. Hãy thử lại hành trình.';
    else roadCredits.textContent='Đang tải nền đường phố đồng bộ…';
  }
  function syncRoadBasemap(wanted){
    if(nativeRoadDisplay)wanted=false;
    if(roadBasemapWanted===wanted)return;
    roadBasemapWanted=wanted;
    void roadBasemap.setBasemap(wanted?'routing':'street');
    updateRoadCredits(roadBasemap.getState());
  }
  let connectorInFlight=null;
  let travelEpoch=0;
  let focusEpoch=0,renderedJourney=null,renderedSelection=null,renderedMode=null;
  let originalMinZoom=null,renderedSource=null,renderedRoad=null,renderedConnector=null,renderTimer=null;
  // The sidebar can place controls beside the panel rather than inside it.
  const query=selector=>shell?.querySelector?.(selector)||shell?.ownerDocument?.querySelector?.(selector)||globalThis.document?.querySelector?.(selector);
  const input=query('#full-journey-endpoint');
  const label=query('#full-journey-endpoint-label');
  const summary=query('#full-journey-summary');
  const submit=query('#full-journey-submit');
  const gps=query('#full-journey-gps');
  const controls=query('#full-journey-fields');
  const form=query('#full-journey-form');
  const toggle=query('#full-journey-toggle');
  const modeControls=query('#journey-map-modes');
  const modeButtons=new Map(['all','road','indoor'].map(mode=>[mode,
    modeControls?.querySelector?.(`[data-journey-focus="${mode}"]`)||query(`[data-journey-focus="${mode}"]`)]));
  const gapButton=query('[data-journey-focus="gap"]');
  const suggestions=query('#full-journey-suggestions');
  const directions=query('#full-journey-directions');
  const steps=query('#full-journey-steps');
  const directionsNote=query('#full-journey-directions-note');
  let toolsPanel=null,travelControls=null,etaElement=null,previewButton=null;
  let selectedPlace=null,suggestedPlaces=[],suggestionEpoch=0,suggestionTimer=null,suggestionAbort=null,activeSuggestion=-1;
  const bindings=[];
  const bind=(element,event,fn)=>{if(element?.addEventListener){element.addEventListener(event,fn);bindings.push(()=>element.removeEventListener?.(event,fn));}};
  const visible=value=>{if(shell){shell.hidden=!value;shell.setAttribute?.('aria-hidden',String(!value));}};
  const validSnapshot=()=>!disposed && state.phase!=='idle' && (!state.isCurrent || state.isCurrent());
  const abortPending=()=>{pending?.abort();pending=null;};
  const setStatus=(message,kind='info')=>{if(statusElement){statusElement.textContent=message;statusElement.dataset.state=kind;statusElement.hidden=!message;}};
  const setBusy=value=>{shell?.setAttribute?.('aria-busy',String(value));if(submit)submit.disabled=value;if(gps)gps.disabled=value;};
  const hasRoutedLegs=()=>state.journey?state.legs.some(leg=>leg.kind!=='gap'&&leg.coordinates.length>=2):Boolean(state.road);
  const updateGapButton=()=>{if(gapButton)gapButton.hidden=!((state.journey||state.road) && state.connectionConnected===false&&!hasRoutedLegs());};
  function updateModes(){
    if(modeControls)modeControls.hidden=!(state.journey&&state.hasOutdoor);
    for(const [mode,button] of modeButtons){
      if(!button)continue;
      button.disabled=mode==='road'?!state.legs.some(leg=>['air','road'].includes(leg.kind)):mode==='indoor'?!state.hasIndoor:false;
      button.setAttribute?.('aria-pressed',String(Boolean(state.journey)&&state.mode===mode));
    }
  }

  function clearSuggestions(){
    ++suggestionEpoch;
    clearTimeout(suggestionTimer);suggestionTimer=null;
    suggestionAbort?.abort();suggestionAbort=null;
    suggestedPlaces=[];activeSuggestion=-1;
    suggestions?.replaceChildren?.();
    if(suggestions)suggestions.hidden=true;
    input?.setAttribute?.('aria-expanded','false');
    input?.removeAttribute?.('aria-activedescendant');
  }
  function choosePlace(index){
    const place=suggestedPlaces[index];if(!place)return;
    selectedPlace=place;
    if(input)input.value=place.label;
    clearSuggestions();
    setStatus(`Đã chọn ${place.label}. Bấm “Tính toàn trình” để xem đường đi.`);
  }
  function renderSuggestions(items){
    if(!suggestions)return;
    suggestions.replaceChildren?.();
    suggestedPlaces=items;activeSuggestion=-1;
    const doc=suggestions.ownerDocument||globalThis.document;
    if(!doc)return;
    for(const [index,place] of items.entries()){
      const option=doc.createElement('button');option.type='button';option.id=`full-journey-place-${index}`;
      option.setAttribute('role','option');option.setAttribute('aria-selected','false');
      option.textContent=place.name;
      if(place.address&&place.address!==place.name){
        const address=doc.createElement('small');address.textContent=place.address;option.append(address);
      }
      option.addEventListener('click',()=>choosePlace(index));
      suggestions.append(option);
    }
    suggestions.hidden=items.length===0;
    input?.setAttribute?.('aria-expanded',String(items.length>0));
  }
  function setActiveSuggestion(index){
    if(!suggestedPlaces.length)return;
    activeSuggestion=(index+suggestedPlaces.length)%suggestedPlaces.length;
    for(const [i,option] of Array.from(suggestions?.children||[]).entries()){
      option.setAttribute?.('aria-selected',String(i===activeSuggestion));
    }
    input?.setAttribute?.('aria-activedescendant',`full-journey-place-${activeSuggestion}`);
  }
  function scheduleSuggestions(){
    selectedPlace=null;clearSuggestions();
    if(!validSnapshot()||!state.roadAllowed)return;
    const query=input?.value?.trim()||'';
    if(query.length<2||!routeApiKey)return;
    const token=suggestionEpoch;
    suggestionTimer=setTimeout(async()=>{
      if(token!==suggestionEpoch||disposed)return;
      const aborter=new AbortController();suggestionAbort=aborter;
      try{
        const found=await searchJourneyOutdoorPlaces(query,{apiKey:routeApiKey,fetchImpl,signal:aborter.signal});
        if(token!==suggestionEpoch||!validSnapshot()||input?.value.trim()!==query)return;
        renderSuggestions(found);
        if(!found.length)setStatus('Không có gợi ý phù hợp. Thử ghi rõ tên đường, phường hoặc quận; bạn vẫn có thể nhập tọa độ.','warning');
      }catch(error){
        if(token===suggestionEpoch && error?.name!=='AbortError'){
          clearSuggestions();setStatus('Không tải được gợi ý địa điểm. Bạn vẫn có thể nhập địa chỉ trực tiếp hoặc tọa độ.','warning');
        }
      }finally{if(suggestionAbort===aborter)suggestionAbort=null;}
    },suggestionDelayMs);
  }

  const page=shell?.ownerDocument||globalThis.document;
  const view=page?.defaultView||globalThis.window;
  function language(){
    const lang=String(view?.TranslationManager?.currentLang||page?.documentElement?.lang||'vi').toLowerCase().split('-')[0];
    return Object.hasOwn(summaryLabels,lang)?lang:'vi'; // App language "vn" uses Vietnamese formatting.
  }
  const labels=()=>summaryLabels[language()];
  const meters=value=>value>=1000?`${(value/1000).toLocaleString(language(),{maximumFractionDigits:1})} km`:`${Math.round(value)} m`;
  const duration=seconds=>{
    if(!Number.isFinite(seconds)||seconds<0)return 'thời gian chưa xác định';
    const minutes=Math.ceil(seconds/60),hours=Math.floor(minutes/60);
    const {hour,minute}=labels();
    return hours?`${hours} ${hour}${minutes%60?` ${minutes%60} ${minute}`:''}`:`${minutes} ${minute}`;
  };
  const gapDistance=leg=>Number.isFinite(leg.gapMeters)?leg.gapMeters:leg.distanceMeters;
  const instructionText=instruction=>typeof instruction==='string'?instruction:
    [instruction?.text,instruction?.message,instruction?.action].find(value=>typeof value==='string')||'';
  const metricDuration=(seconds,estimated)=>estimated?`${labels().estimated} ${duration(seconds)}`:duration(seconds);
  function journeyDuration(journey){
    const total=journey.totalDurationSeconds,known=journey.knownDurationSeconds;
    if(!journey.hasUnknownDuration&&Number.isFinite(total)&&total>=0)return duration(total);
    return Number.isFinite(known)&&known>0?duration(known):'';
  }
  function handoffNotice(distance){
    const {handoff,straight,excluded}=labels();
    const length=Number.isFinite(distance)&&distance>0?` (${straight} ≈ ${meters(distance)})`:'';
    return `⚠ ${handoff}${length}. ${excluded}`;
  }
  function renderSummary(element,time,distance,flightLabel='',scope='',notice=''){
    if(!element)return;
    const doc=element.ownerDocument||globalThis.document;
    element.setAttribute?.('title',[scope,notice].filter(Boolean).join(' · '));
    const parts=[['journey-summary-label',flightLabel],['journey-summary-scope',scope],
      ['journey-summary-time',time],['journey-summary-distance',distance],['journey-summary-gap',notice]];
    if(!doc?.createElement||!element.replaceChildren||!element.append){
      element.textContent=parts.map(([,text])=>text).filter(Boolean).join(' ');return;
    }
    element.replaceChildren();
    for(const [className,text] of parts){
      if(!text)continue;
      if(element.children.length){
        const space=doc.createElement('span');space.textContent=' ';space.setAttribute('aria-hidden','true');element.append(space);
      }
      const part=doc.createElement('span');part.className=className;part.textContent=text;
      if(className==='journey-summary-gap')part.setAttribute('role','note');
      element.append(part);
    }
  }
  function renderRouteSummary(element,flightLabel=''){
    if(!element)return;
    const {journey,mode,legs}=state;
    const copy=labels();
    const gaps=legs.filter(leg=>leg.kind==='gap');
    const hasGaps=state.connectionConnected===false||journey?.hasUnroutedGaps;
    const notices=(gaps.length?gaps:journey?.gaps||[]).filter(leg=>leg.reason==='UNCONNECTED_HANDOFF')
      .map(leg=>handoffNotice(gapDistance(leg)));
    if(!journey&&hasGaps)notices.push(handoffNotice(state.gapMeters));
    let scope=hasGaps?copy.all:'';
    let estimated=journey?.hasEstimatedDuration||state.road?.durationEstimated;
    let distance=journey?journey.totalDistanceMeters:state.road?.distanceMeters+(state.indoorDistanceMeters||0);
    let time=journey?journeyDuration(journey):
      Number.isFinite(state.road?.durationSeconds)&&state.road.durationSeconds>=0?duration(state.road.durationSeconds):'';
    if(journey&&mode!=='all'){
      // Match the preview timeline. Connectors are played only in all mode.
      const selected=legs.filter(leg=>leg.kind===mode||(mode==='road'&&leg.kind==='air'));
      const sum=key=>selected.length&&selected.every(leg=>Number.isFinite(leg[key])&&leg[key]>=0)
        ?selected.reduce((total,leg)=>total+leg[key],0):null;
      scope=copy[mode];
      estimated=selected.some(leg=>leg.durationEstimated);
      distance=sum('distanceMeters');
      const seconds=sum('durationSeconds');
      time=seconds===null?'':duration(seconds);
    }else if(!Number.isFinite(distance)&&Number.isFinite(journey?.knownDistanceMeters)){
      scope=copy.known;
      distance=journey.knownDistanceMeters;
    }
    if(estimated&&time)scope=[scope,copy.estimated].filter(Boolean).join(' · ');
    renderSummary(element,time,Number.isFinite(distance)&&distance>=0?meters(distance):'',flightLabel,scope,notices.join(' '));
  }
  function updateJourneyTools(){
    const doc=shell?.ownerDocument||globalThis.document;
    if(!toolsPanel&&doc&&shell?.append){
      toolsPanel=doc.createElement('div');toolsPanel.className='full-journey-tools';
      travelControls=doc.createElement('div');travelControls.id='full-journey-travel-modes';
      travelControls.className='full-journey-travel-modes';
      travelControls.setAttribute('role','group');travelControls.setAttribute('aria-label','Phương thức di chuyển ngoài trời');
      for(const mode of JOURNEY_TRAVEL_MODES){
        const button=doc.createElement('button');button.type='button';
        button.setAttribute('data-journey-travel-mode',mode);button.textContent=travelLabels[mode];
        bind(button,'click',()=>{void setTravelMode(mode);});travelControls.append(button);
      }
      etaElement=doc.createElement('p');etaElement.id='full-journey-eta';etaElement.className='full-journey-eta';
      etaElement.setAttribute('role','status');etaElement.setAttribute('aria-live','polite');
      previewButton=doc.createElement('button');previewButton.type='button';previewButton.id='full-journey-preview';
      previewButton.className='full-journey-preview';previewButton.innerHTML=`${journeyIcon('play')} Xem trước hành trình`;
      bind(previewButton,'click',()=>{void preview();});
      toolsPanel.append(travelControls,etaElement,previewButton);
      if(directions?.parentNode===shell)shell.insertBefore(toolsPanel,directions);
      else shell.append(toolsPanel);
    }
    const active=state.phase!=='idle',outdoor=state.journey?state.legs.some(leg=>leg.kind==='road'):state.roadAllowed;
    if(travelControls){
      travelControls.hidden=!active||!outdoor||state.mode==='indoor';
      travelControls.setAttribute('aria-busy',String(state.requestedTravelMode!==state.travelMode));
      for(const button of travelControls.children){
        const selected=button.getAttribute('data-journey-travel-mode')===state.requestedTravelMode;
        button.setAttribute('aria-pressed',String(selected));
        button.className=`full-journey-travel-mode${selected?' is-selected':''}`;
        button.disabled=!active||!outdoor||Boolean(state.journey&&typeof state.onTravelModeChange!=='function');
      }
    }
    if(etaElement){
      const hasRoute=Boolean(state.journey||state.road);
      // The sidebar already presents these totals above the map modes.
      // Keep the secondary host for standalone layouts that omit that summary.
      etaElement.hidden=!hasRoute||Boolean(summary);
      if(!hasRoute){etaElement.textContent='';etaElement.setAttribute('title','');}
      else renderRouteSummary(etaElement);
    }
    if(previewButton)previewButton.hidden=!active||!(state.journey||state.road)||typeof state.onPreview!=='function';
  }
  function instructionCard(doc,step,number,selected){
    const button=doc.createElement('button');button.type='button';
    button.className=`full-journey-step-card${selected?' is-selected':''}`;
    button.setAttribute('aria-current',selected?'step':'false');
    const distance=doc.createElement('span'),description=doc.createElement('span'),badge=doc.createElement('span');
    distance.className='full-journey-step-distance';
    distance.textContent=Number.isFinite(step.distanceFromPreviousMeters)&&step.distanceFromPreviousMeters>=0?meters(step.distanceFromPreviousMeters):'';
    description.className='full-journey-step-description';description.textContent=step.text;
    badge.className='full-journey-step-number';badge.textContent=String(number);
    // Keep the existing distance/description slots; CSS can position the badge.
    button.append(distance,description,badge);return button;
  }
  function renderJourneyDirections(){
    if(directions)directions.hidden=false;
    const currentJourney=state.journey,currentEpoch=epoch;
    const doc=steps?.ownerDocument||globalThis.document;
    let nextNumber=1;
    if(doc&&steps)for(const entries of groupIndoorJourneyLegs(state.legs)){
      const {legIndex,leg}=entries[0];
      let number=nextNumber;
      nextNumber+=entries.reduce((sum,{leg})=>sum+leg.instructions.filter(step=>step.text.trim()).length,0);
      if(state.mode!=='all'&&leg.kind==='gap'&&String(leg.reason||'').startsWith('AIR_'))continue;
      if(leg.kind!=='gap'&&state.mode!=='all'&&
        (state.mode==='road'?!['air','road'].includes(leg.kind):!['indoor','connector'].includes(leg.kind)))continue;
      const group=doc.createElement('li');
      group.className=leg.kind==='gap'?'full-journey-gap-warning':'full-journey-leg';
      group.setAttribute('data-journey-kind',leg.kind);
      group.setAttribute('data-journey-leg-index',String(legIndex));
      if(leg.kind==='gap'){
        group.hidden=hasRoutedLegs()&&!['UNCONNECTED_HANDOFF','AIR_ARRIVAL_ACCESS','OUTDOOR_ROUTE_UNAVAILABLE','AIR_ROUTE_DATA_UNAVAILABLE'].includes(leg.reason);
        if(leg.reason)group.setAttribute('data-gap-reason',leg.reason);
        group.setAttribute('role','note');
        const distance=gapDistance(leg);
        group.textContent=leg.reason==='UNCONNECTED_HANDOFF'?handoffNotice(distance)
          : leg.reason==='AIR_ROUTE_DATA_UNAVAILABLE'
          ? 'Chưa có dữ liệu đường bay được đối chiếu cho đoạn này. Chỉ các đoạn có nguồn mới được vẽ; hành trình trong nhà ga vẫn được giữ.'
          : leg.reason==='OUTDOOR_ROUTE_UNAVAILABLE'
          ? 'Chưa có tuyến ngoài trời đến điểm đã chọn. Phần hành trình trong nhà ga vẫn được giữ.'
          : `⚠ ${leg.reason==='AIR_ARRIVAL_ACCESS'?'Đoạn vào gate / nhà ga':'Đoạn kết nối'} chưa xác minh${Number.isFinite(distance)&&distance>1?` · ${meters(distance)}`:''}.`;
      }else{
        const heading=doc.createElement('h3'),list=doc.createElement('ol');
        heading.className='journey-leg-heading';
        const roadMode=leg.travelMode||state.travelMode;
        heading.innerHTML=leg.kind==='air'?`${journeyIcon('airplane')} Chặng bay · ${leg.geometrySource==='provider-observed-track'?'Ghi nhận thực tế':leg.geometrySource==='published-network-reference'?'Mô phỏng theo mạng công bố':'Mô phỏng'}`:
          leg.kind==='road'?`${journeyIcon(roadMode==='pedestrian'?'footprints':roadMode==='motorcycle'?'motorcycle':'car')} Đường bộ`:
          `${journeyIcon('footprints')} ${leg.kind==='connector'?'Đi bộ kết nối':'Trong nhà ga'}`;
        list.className='full-journey-leg-steps';
        for(const {leg,legIndex} of entries)for(const [instructionIndex,step] of leg.instructions.entries()){
          if(!step.text.trim())continue;
          const selected=state.selectedJourneyStep;
          const row=doc.createElement('li'),button=instructionCard(doc,step,number++,selected?.legIndex===legIndex&&selected.instructionIndex===instructionIndex);
          button.setAttribute('data-journey-leg-index',String(legIndex));
          button.setAttribute('data-journey-instruction-index',String(instructionIndex));
          button.addEventListener('click',()=>{
            if(disposed||state.journey!==currentJourney||epoch!==currentEpoch)return;
            void selectJourneyStep(legIndex,instructionIndex);
          });
          row.append(button);list.append(row);
        }
        group.append(heading);
        if(list.children.length)group.append(list);
        else{
          const notice=doc.createElement('p');
          notice.setAttribute('role','note');
          notice.textContent='Chưa có chỉ dẫn chi tiết cho chặng này.';
          group.append(notice);
        }
        const metadata=doc.createElement('p');metadata.className='full-journey-leg-meta';
        const total=entries.length===1?leg:{
          distanceMeters:entries.every(({leg})=>Number.isFinite(leg.distanceMeters)&&leg.distanceMeters>=0)
            ?entries.reduce((sum,{leg})=>sum+leg.distanceMeters,0):null,
          durationSeconds:entries.every(({leg})=>Number.isFinite(leg.durationSeconds)&&leg.durationSeconds>=0)
            ?entries.reduce((sum,{leg})=>sum+leg.durationSeconds,0):null,
          durationEstimated:entries.some(({leg})=>leg.durationEstimated),
        };
        const mode=leg.kind==='air'?'airplane':leg.kind==='road'?(leg.travelMode||state.travelMode):'pedestrian';
        metadata.textContent=[mode==='airplane'?(leg.geometrySource==='provider-observed-track'?'Máy bay · Dữ liệu Flightradar24':leg.geometrySource==='provider-estimated-track'?'Máy bay · Vị trí ước tính của nhà cung cấp':'Máy bay · Không phải quỹ đạo bay thực tế'):travelLabels[mode]||'Phương thức chưa xác định',
          Number.isFinite(total.distanceMeters)&&total.distanceMeters>=0?meters(total.distanceMeters):'',
          Number.isFinite(total.durationSeconds)&&total.durationSeconds>=0?metricDuration(total.durationSeconds,total.durationEstimated):''].filter(Boolean).join(' · ');
        group.append(metadata);
      }
      steps.append(group);
    }
    if(directionsNote){
      directionsNote.hidden=hasRoutedLegs();
      directionsNote.textContent=directionsNote.hidden?'':'Đoạn kết nối chưa xác minh.';
    }
  }
  function renderDirections(){
    if(state.journey||state.road)renderRouteSummary(summary,state.flightLabel);
    updateJourneyTools();
    steps?.replaceChildren?.();
    if(state.journey){renderJourneyDirections();return;}
    if(directionsNote){directionsNote.textContent='';directionsNote.hidden=true;}
    if(directions)directions.hidden=!state.road;
    if(!state.road)return;
    const instructions=state.road.instructions||[];
    const doc=steps?.ownerDocument||globalThis.document;
    if(doc&&steps){
      const currentRoad=state.road,currentEpoch=epoch;
      for(const [index,step] of instructions.entries()){
        const row=doc.createElement('li'),button=instructionCard(doc,step,index+1,index===state.selectedInstructionIndex);
        if(index===0)button.children[0].textContent='Bắt đầu';
        button.addEventListener('click',()=>{
          if(!validSnapshot()||state.road!==currentRoad||epoch!==currentEpoch)return;
          state.selectedInstructionIndex=index;renderDirections();renderedRoad=null;syncLayers();
          const snapshot=state;state.onStepSelect?.({legIndex:null,instructionIndex:index},getState());
          if(state===snapshot&&validSnapshot())void focus('step');
        });
        row.append(button);steps.append(row);
      }
    }
  }

  function removeLayers(map=boundMap) {
    if(!map)return;
    for(const id of LAYERS){try{if(map.getLayer(id))map.removeLayer(id);}catch{}}
    try{if(map.getSource(SOURCE))map.removeSource(SOURCE);}catch{}
  }
  function features() {
    if(state.journey){
      const result=[];
      // The indoor portion is drawn by Mappedin Navigation in 3D. The outdoor
      // GeoJSON source must become empty in indoor-only mode so that previous
      // road/connector layers do not remain visible after changing modes.
      if(state.mode==='indoor')return {type:'FeatureCollection',features:result};
      for(const [legIndex,leg] of state.legs.entries()){
        const coordinates=leg.coordinates;
        if(state.mode==='road'&&leg.kind==='gap'&&String(leg.reason||'').startsWith('AIR_'))continue;
        if(state.mode==='road' && !['air','road','connector','gap'].includes(leg.kind))continue;
        if((leg.kind==='air'||leg.kind==='road'||leg.kind==='connector')&&coordinates.length>1&&!leg.visualArc){
          for(const segment of leg.kind==='air'&&leg.geometrySegments?leg.geometrySegments:[coordinates]){
            const line=lineFeature(segment,leg.kind);line.properties.legIndex=legIndex;result.push(line);
          }
          if(leg.kind==='road')result.push(...trafficFeatures(leg,legIndex));
        }
        if(coordinates.length)for(const [coordinate,end] of [[coordinates[0],'start'],[coordinates.at(-1),'end']]){
          result.push(pointFeature(coordinate,`${leg.kind}-${end}`,{legIndex,gapBoundary:leg.kind==='gap',
            ...(coordinate.floorId?{floorId:coordinate.floorId}:{})}));
        }
      }
      const selected=state.selectedJourneyStep;
      const step=selected&&state.legs[selected.legIndex]?.instructions[selected.instructionIndex];
      if(step?.point && (state.mode!=='road' || state.legs[selected.legIndex]?.kind!=='indoor'))result.push(pointFeature(step.point,'selected-step',{...selected,
        ...(step.point.floorId?{floorId:step.point.floorId}:{})}));
      return result.length?{type:'FeatureCollection',features:result}:null;
    }
    const road=state.road?.coordinates;
    if(!road?.length)return null;
    const result=[lineFeature(road,'road'),...trafficFeatures(state.road)];
    if(state.connectorCoordinates.length>1)result.push(lineFeature(state.connectorCoordinates,'connector'));
    // Mark both ends of an unresolved gap. A marker cannot be mistaken for a
    // navigable line across private roads or unverified elevation changes.
    const incomplete=!state.connectionConnected;
    result.push(pointFeature(road[0],'road-start',{gapBoundary:incomplete&&state.direction==='arrival'}));
    result.push(pointFeature(road.at(-1),'road-end',{gapBoundary:incomplete&&state.direction==='departure'}));
    result.push(pointFeature(getIndoorHandoff({direction:state.direction,coordinates:state.indoorCoordinates}),'handoff',{gapBoundary:incomplete}));
    const selected=state.road.instructions?.[state.selectedInstructionIndex];
    if(selected?.point)result.push(pointFeature(selected.point,'selected-step'));
    return {type:'FeatureCollection',features:result};
  }
  function syncLayers() {
    if(syncing||disposed)return false;
    syncing=true;
    try{
      syncRoadBasemap(Boolean(validSnapshot()&&state.mode!=='indoor'&&(state.journey?state.legs.some(leg=>leg.kind==='road'&&leg.coordinates.length>1):state.road?.coordinates?.length>1)));
      airArcs.show(validSnapshot()?state.journey:null,state.mode);
      if(!validSnapshot()){removeLayers();return false;}
      let data=features();const map=mapView.Outdoor.map;
      if(!data||!map)return false;
      data=alignDisplay(data,map);const displayData=JSON.stringify(data);
      if(boundMap!==map){
        if(boundMap){removeLayers();boundMap.off?.('style.load',refreshStyle);boundMap.off?.('styledata',refreshStyle);boundMap.off?.('sourcedata',refreshNativeRoads);boundMap.off?.('moveend',refreshNativeRoads);}
        boundMap=map;map.on?.('style.load',refreshStyle);map.on?.('styledata',refreshStyle);map.on?.('sourcedata',refreshNativeRoads);map.on?.('moveend',refreshNativeRoads);
      }
      const source=map.getSource(SOURCE);
      if(source){
        if(displayData!==renderedDisplayData || source!==renderedSource || state.road!==renderedRoad || state.connectorCoordinates!==renderedConnector ||
          state.journey!==renderedJourney || state.selectedJourneyStep!==renderedSelection || state.mode!==renderedMode)source.setData(data);
      }else map.addSource(SOURCE,{type:'geojson',data,tolerance:0,maxzoom:24});
      renderedDisplayData=displayData;renderedSource=map.getSource(SOURCE);renderedRoad=state.road;renderedConnector=state.connectorCoordinates;
      renderedJourney=state.journey;renderedSelection=state.selectedJourneyStep;renderedMode=state.mode;
      if(!map.getLayer(LAYERS[0]))map.addLayer({id:LAYERS[0],type:'line',source:SOURCE,filter:['==',['get','kind'],'road'],layout:{'line-cap':'round','line-join':'round'},paint:{'line-color':'#214ca6','line-width':5,'line-opacity':0.94}});
      if(data.features.some(feature=>feature.properties.kind==='air')&&!map.getLayer(LAYERS[4]))map.addLayer({id:LAYERS[4],type:'line',source:SOURCE,filter:['==',['get','kind'],'air'],layout:{'line-cap':'round','line-join':'round'},paint:{'line-color':'#214ca6','line-width':4,'line-dasharray':[2,2],'line-opacity':0.9}});
      if(!map.getLayer(LAYERS[1]))map.addLayer({id:LAYERS[1],type:'line',source:SOURCE,filter:['==',['get','kind'],'connector'],layout:{'line-cap':'round','line-join':'round'},paint:{'line-color':'#15906a','line-width':5,'line-dasharray':[2,1]}});
      if(data.features.some(feature=>feature.properties.kind==='road-traffic')){
        if(!map.getLayer(LAYERS[3]))map.addLayer({id:LAYERS[3],type:'line',source:SOURCE,
          filter:['==',['get','kind'],'road-traffic'],layout:{'line-cap':'round','line-join':'round'},
          paint:{'line-color':['get','trafficColor'],'line-width':5,'line-opacity':1}},map.getLayer(LAYERS[2])?LAYERS[2]:undefined);
      }else if(map.getLayer(LAYERS[3]))map.removeLayer(LAYERS[3]);
      if(!map.getLayer(LAYERS[2]))map.addLayer({id:LAYERS[2],type:'circle',source:SOURCE,filter:['==',['geometry-type'],'Point'],paint:{
        'circle-radius':['case',['==',['get','kind'],'selected-step'],9,['==',['get','gapBoundary'],true],8,5],
        'circle-color':['case',['==',['get','kind'],'selected-step'],'#0ea5e9',['==',['get','gapBoundary'],true],'#f97316','#ffffff'],
        'circle-stroke-color':['case',['==',['get','kind'],'selected-step'],'#083b63',['==',['get','gapBoundary'],true],'#7c2d12','#214ca6'],
        'circle-stroke-width':3,
      }});
      syncRoadVisibility(roadBasemap.getState());
      if(state.renderFailure)publishRoadStatus(true);
      return true;
    }catch{
      // Style replacement can temporarily reject new sources. The native
      // outdoor/style events retry with the same already-computed geometry.
      return false;
    }finally{syncing=false;}
  }
  function publishRoadStatus(rendered){
    if(!rendered && state.renderFailure && state.phase==='error')return;
    if(!rendered && renderTimer!==null)return;
    clearTimeout(renderTimer);renderTimer=null;
    if(!rendered){
      state.renderFailure=true;
      state.phase='rendering';setStatus('Đang chờ lớp bản đồ ngoài trời sẵn sàng để hiển thị tuyến…','loading');
      const snapshot=state;
      renderTimer=setTimeout(()=>{renderTimer=null;if(state===snapshot&&state.phase==='rendering'){state.phase='error';setStatus('Chưa hiển thị được lớp đường ngoài trời. Hãy tính lại tuyến; bản vẽ và đường trong nhà vẫn được giữ.','warning');}},5000);
      renderTimer.unref?.();return;
    }
    state.renderFailure=false;state.phase=state.connectionConnected?'ready':'partial';
    if(hasRoutedLegs()){setStatus('',state.connectionConnected?'ready':'warning');return;}
    if(state.journey){
      setStatus(state.connectionConnected?'Đã hiển thị hành trình trên Mappedin.':
        `Hành trình có đoạn kết nối chưa xác minh${state.gapMeters>0?` · ${meters(state.gapMeters)}`:''} (hai chấm cam); cần dữ liệu đường đi được xác minh.`,state.connectionConnected?'ready':'warning');
      return;
    }
    setStatus(state.connectionConnected
      ? `Đã ghép tuyến ngoài trời và trong nhà trên Mappedin. ${state.warning||'Điểm nối theo hình học bản đồ; chưa phải nghiệm thu vận hành.'}`
      : `Hai chặng đang hiển thị cùng bản đồ, nhưng thiếu đường kết nối ${Math.round(state.gapMeters)} m từ điểm dừng xe đến cửa nhà ga (hai chấm cam). Cần dữ liệu đường nội bộ sân bay được xác minh.`,state.connectionConnected?'ready':'warning');
  }
  function refreshStyle(){
    if(syncing||disposed)return;
    const rendered=syncLayers();
    if((state.road||state.journey)&&validSnapshot()&&features()&&!rendered)publishRoadStatus(false);
  }
  mapView.on?.('outdoor-view-loaded',refreshStyle);
  mapView.on?.('outdoor-style-loaded',refreshStyle);

  async function focus(mode='all') {
    const focusToken=++focusEpoch;
    if(!validSnapshot()||typeof focusCoordinates!=='function')return;
    const token=epoch,snapshot=state;
    const guard={isCurrent:()=>focusEpoch===focusToken&&epoch===token&&state===snapshot&&validSnapshot()};
    if(state.journey){
      const selected=state.selectedJourneyStep;
      const leg=selected&&state.legs[selected.legIndex];
      const step=leg?.instructions[selected.instructionIndex];
      let coordinates=mode==='step'?(step?.point?[step.point]:[]):
        mode==='all'?state.coordinates:
        state.legs.filter(leg=>leg.kind===mode||(mode==='road'&&leg.kind==='air')).flatMap(leg=>leg.coordinates);
      if(mode==='indoor'&&!coordinates.length){
        // A terminal door can itself be the handoff/destination: the planner
        // correctly omits a zero indoor leg, but its observed floor still
        // anchors the native terminal view. Never infer a floor for road points.
        coordinates=normalizeJourneyCoordinates([
          ...state.coordinates,
          ...state.legs.flatMap(leg=>[...leg.coordinates,leg.from,leg.to]),
          ...(state.journey.gaps||[]).flatMap(gap=>[...(gap.coordinates||[]),gap.from,gap.to]),
        ].map(normalizeJourneyCoordinate).filter(point=>point?.floorId));
      }
      if(coordinates.length)await focusCoordinates(coordinates,mode==='step'?(leg.kind==='indoor'?'indoor-step':'road-step'):mode,guard);
      return;
    }
    const roadBoundary=state.direction==='departure'?state.road?.coordinates.at(-1):state.road?.coordinates[0];
    const coordinates=mode==='step'?(state.road?.instructions?.[state.selectedInstructionIndex]?.point?
      [state.road.instructions[state.selectedInstructionIndex].point]:[]):
      mode==='gap'?(!state.connectionConnected && roadBoundary ?
      [roadBoundary,getIndoorHandoff({direction:state.direction,coordinates:state.indoorCoordinates})]:[]):
      mode==='indoor'?state.indoorCoordinates:mode==='road'?state.road?.coordinates:
      [...(state.road?.coordinates||[]),...state.connectorCoordinates,...state.indoorCoordinates];
    if(coordinates?.length)await focusCoordinates(coordinates,mode==='step'?'road-step':mode,
      guard);
  }
  /**
   * Change visible layers, guidance and camera; keep the planner model cached.
   * @param {JourneyDisplayMode} [mode]
   */
  async function setMode(mode='all'){
    if(!validSnapshot()||!state.journey||!['all','road','indoor'].includes(mode))return getState();
    if(mode==='road'&&!state.legs.some(leg=>['air','road'].includes(leg.kind))||mode==='indoor'&&!state.hasIndoor)return getState();
    const snapshot=state,changed=state.mode!==mode;
    state.mode=mode;updateModes();renderDirections();syncLayers();
    if(changed)state.onModeChange?.(mode);
    if(state===snapshot&&validSnapshot())await focus(mode);
    return getState();
  }
  /** Indices refer to the original planner legs/instructions, regardless of the active tab. */
  async function selectJourneyStep(legIndex,instructionIndex){
    if(!validSnapshot()||!state.journey||!Number.isInteger(legIndex)||!Number.isInteger(instructionIndex))return getState();
    const instruction=state.legs[legIndex]?.instructions[instructionIndex];
    if(!instruction?.text.trim())return getState();
    state.selectedJourneyStep={legIndex,instructionIndex};
    renderDirections();syncLayers();
    const snapshot=state;state.onStepSelect?.({...state.selectedJourneyStep},getState());
    if(state===snapshot&&validSnapshot())await focus('step');return getState();
  }
  /** Provider names: pedestrian / motorcycle / car. Indoor legs always walk.
   * Cached journeys request a reroute via onTravelModeChange(mode, {journey,
   * isCurrent}); the parent must displayJourney() the new result. The callback
   * may return a promise; rejection restores the current choice. The guard is
   * invalidated by a newer mode request, route, close or navigation change.
   * requestedTravelMode is intent; travelMode continues to describe the route.
   */
  async function setTravelMode(mode){
    validateJourneyTravelMode(mode);
    if(!validSnapshot()||state.mode==='indoor'||(state.journey&&!state.legs.some(leg=>leg.kind==='road'))||
      (!state.journey&&!state.roadAllowed)||mode===state.requestedTravelMode)return getState();
    if(state.journey&&typeof state.onTravelModeChange!=='function')return getState();
    const snapshot=state,token=++travelEpoch;
    state.requestedTravelMode=mode;updateJourneyTools();
    if(!state.journey){
      if(state.routeEndpoint)return routeTo(state.routeEndpoint);
      if(state.outdoorEndpoint)return routeTo(state.outdoorEndpoint);
      state.travelMode=mode;updateJourneyTools();return getState();
    }
    const isCurrent=()=>state===snapshot&&travelEpoch===token&&validSnapshot();
    try{await state.onTravelModeChange(mode,{journey:state.journey,isCurrent});}
    catch(error){
      if(isCurrent()){
        state.requestedTravelMode=state.travelMode;updateJourneyTools();reportError(error);
      }
    }
    return getState();
  }
  /** Delegate playback to the parent; this renderer never owns its lifecycle. */
  async function preview(){
    if(validSnapshot()&&(state.journey||state.road)&&typeof state.onPreview==='function')await state.onPreview(getState());
    return getState();
  }
  function invalidate() {
    // Basemap mutations synchronously emit styledata. Invalidate the snapshot
    // first so those callbacks cannot reactivate the journey being closed.
    state=initialState();
    syncRoadBasemap(false);
    airArcs.clear();
    ++epoch;++focusEpoch;++travelEpoch;abortPending();clearSuggestions();selectedPlace=null;
    removeLayers();visible(false);setBusy(false);renderDirections();
    updateGapButton();updateModes();
    if(summary){summary.textContent='';summary.setAttribute?.('title','');}
    if(controls)controls.hidden=true;
    if(form)form.hidden=true;
    if(toggle)toggle.hidden=true;
    clearTimeout(renderTimer);renderTimer=null;
    if(originalMinZoom!==null)mapView.Camera?.setMinZoomLevel?.(originalMinZoom);
    originalMinZoom=null;
  }
  /**
   * Display a completed mixed-planner result. Never calls routing, geolocation or native Navigation.
   * @param {DisplayJourney} journey
   * @param {{
   *   isCurrent?: () => boolean, flightLabel?: string, onModeChange?: (mode: JourneyDisplayMode) => void,
   *   formatIndoorInstruction?: (instruction: unknown, leg: JourneyDisplayLeg, index: number) => string|null|undefined,
   *   prepareIndoorInstructions?: (leg: JourneyDisplayLeg) => readonly unknown[],
   *   prepareIndoorLegs?: (legs: JourneyDisplayLeg[]) => readonly JourneyDisplayLeg[],
   *   onStepSelect?: JourneyMapState['onStepSelect'], onTravelModeChange?: JourneyMapState['onTravelModeChange'],
   *   onPreview?: JourneyMapState['onPreview']
   * }} [options]
   */
  function displayJourney(journey,{isCurrent,flightLabel='',onModeChange,formatIndoorInstruction,prepareIndoorInstructions,prepareIndoorLegs,onStepSelect,onTravelModeChange,onPreview}={}){
    if(disposed||(isCurrent&&!isCurrent()))return getState();
    if(!Array.isArray(journey?.legs))throw new Error('JOURNEY_LEGS_REQUIRED');
    const displayLegs=prepareIndoorLegs?prepareIndoorLegs(journey.legs):journey.legs.map(leg=>leg.kind==='indoor'&&prepareIndoorInstructions?
      {...leg,instructions:prepareIndoorInstructions(leg)}:leg);
    const legs=displayLegs.map(leg=>({...leg,coordinates:normalizeJourneyCoordinates(leg.coordinates||[]),
      instructions:(leg.instructions||leg.directions?.instructions||[]).map((instruction,index)=>({
        text:String((leg.kind==='indoor'?formatIndoorInstruction?.(instruction,leg,index):undefined)??instructionText(instruction)),
        point:normalizeJourneyCoordinate(instruction?.point??instruction?.coordinate),
        distanceFromPreviousMeters:instruction?.distanceFromPreviousMeters??
          (Number.isFinite(instruction?.distance)&&instruction.distance>=0?instruction.distance:undefined),
      })),
    }));
    const coordinates=(journey.coordinates||legs.flatMap(leg=>leg.coordinates))
      .filter(coordinate=>coordinate!==null && coordinate!==undefined)
      .map(coordinate=>normalizeJourneyCoordinates([coordinate])[0]);
    invalidate();
    const minimum=mapView.Camera?.minZoomLevel;
    originalMinZoom=Number.isFinite(minimum)?minimum:null;
    const gapLegs=legs.filter(leg=>leg.kind==='gap');
    const connected=journey.connected!==false&&!gapLegs.length&&!journey.gaps?.length;
    const travelMode=legs.some(leg=>leg.kind==='road')?(journey.travelMode||legs.find(leg=>leg.kind==='road')?.travelMode||'car'):'pedestrian';
    state={...initialState(),journey,legs,coordinates,isCurrent,flightLabel,onModeChange,onStepSelect,onTravelModeChange,onPreview,
      travelMode,requestedTravelMode:travelMode,
      hasOutdoor:journey.hasOutdoor??legs.some(leg=>['air','road','connector'].includes(leg.kind)),
      hasIndoor:journey.hasIndoor??legs.some(leg=>leg.kind==='indoor'),
      indoorCoordinates:legs.filter(leg=>leg.kind==='indoor').flatMap(leg=>leg.coordinates),
      totalDistanceMeters:journey.totalDistanceMeters,totalDurationSeconds:journey.totalDurationSeconds,knownDurationSeconds:journey.knownDurationSeconds,
      connectionConnected:connected,gapMeters:(gapLegs.length?gapLegs:journey.gaps||[]).reduce((sum,leg)=>sum+(Number.isFinite(gapDistance(leg))?gapDistance(leg):0),0),
      roadAllowed:false,phase:connected?'ready':'partial',
    };
    visible(true);renderDirections();updateModes();updateGapButton();
    publishRoadStatus(features()?syncLayers():true);
    onModeChange?.('all');
    if(state.journey===journey&&validSnapshot())void focus('all');
    return getState();
  }
  function open({direction,indoorCoordinates,indoorDistanceMeters=0,flightLabel='',isCurrent,warning='',roadAllowed=true,
    travelMode='car',onStepSelect,onPreview}={}) {
    validateJourneyTravelMode(travelMode);
    const coordinates=normalizeJourneyCoordinates(indoorCoordinates);
    if(coordinates.length<2)throw new Error('INDOOR_ROUTE_REQUIRED');
    getIndoorHandoff({direction,coordinates});
    invalidate();
    const minimum=mapView.Camera?.minZoomLevel;
    originalMinZoom=Number.isFinite(minimum)?minimum:null;
    state={...initialState(),direction,indoorCoordinates:coordinates,indoorDistanceMeters,flightLabel,isCurrent,warning,roadAllowed,
      travelMode,requestedTravelMode:travelMode,onStepSelect,onPreview,phase:'awaiting-endpoint'};
    if(input)input.value='';
    if(label)label.textContent=direction==='arrival'?'Nơi đến sau khi rời sân bay':'Điểm xuất phát đến sân bay';
    if(summary)summary.textContent=`${flightLabel?flightLabel+' · ':''}Trong nhà ga: ${Math.round(indoorDistanceMeters||0)} m`;
    if(controls)controls.hidden=false;
    if(form)form.hidden=false;
    if(toggle)toggle.hidden=false;
    if(toggle){toggle.textContent='Thu gọn';toggle.setAttribute?.('aria-expanded','true');}
    visible(true);
    updateJourneyTools();
    setStatus(roadAllowed?'Nhập tên nhà, đường, địa danh hoặc tọa độ; chọn gợi ý để tính tuyến ngoài trời.':'Hãy chọn cửa đón xe hoặc lối ra nhà xe trong hành trình chuyến đến để nối chặng ngoài trời.',roadAllowed?'info':'warning');
    return getState();
  }
  function getState(){return {...state,airArc:airArcs.getState(),indoorCoordinates:state.indoorCoordinates.map(p=>({...p}))};}
  function reportError(error) {
    const messages={
      MISSING_ROUTE_API_KEY:'Chưa cấu hình dịch vụ đường bộ. Tuyến trong nhà ga vẫn được giữ.',
      LOCATION_REQUIRED:'Nhập địa chỉ, tọa độ hoặc cho phép dùng vị trí của bạn.',
      INVALID_COORDINATE:'Tọa độ chưa hợp lệ. Nhập theo dạng vĩ độ, kinh độ.',
      OUTDOOR_ENDPOINT_UNAVAILABLE:'Không tìm thấy địa chỉ. Hãy nhập địa chỉ chi tiết hơn hoặc tọa độ.',
      OUTDOOR_MOTORWAY_RESTRICTED:'Tuyến trả về có đường cao tốc, không phù hợp với xe máy hoặc đi bộ. Hãy chọn điểm khác.',
      OUTDOOR_TRAVEL_MODE_UNAVAILABLE:'Chưa tìm được tuyến hợp lệ cho phương tiện đã chọn. Hãy chọn điểm khác hoặc thử lại.',
      REQUEST_TIMEOUT:'Tính tuyến quá thời gian. Hãy thử lại; tuyến trong nhà vẫn được giữ.',
    };
    setStatus(messages[error?.code||error?.message]||'Không lấy được tuyến ngoài trời. Bạn có thể thử lại; tuyến Mappedin trong nhà vẫn được giữ.','warning');
  }
  async function routeTo(endpoint) {
    if(!validSnapshot()||!state.roadAllowed)return getState();
    clearSuggestions();
    const requestId=++epoch;abortPending();const aborter=new AbortController();pending=aborter;
    clearTimeout(renderTimer);renderTimer=null;state.renderFailure=false;
    const snapshot=state;
    const travelMode=state.requestedTravelMode;
    state.routeEndpoint=endpoint;
    const current=()=>!disposed && epoch===requestId && state===snapshot && !aborter.signal.aborted && validSnapshot();
    // State is mutated within a single snapshot; a new open() replaces it.
    state.phase='loading';state.road=null;state.connectorCoordinates=[];state.selectedInstructionIndex=null;
    removeLayers();renderDirections();setBusy(true);updateGapButton();
    setStatus('Đang tính chặng ngoài trời và kiểm tra đường nối vào nhà ga…','loading');
    let timeout;
    const timedOut=new Promise((_,reject)=>{timeout=setTimeout(()=>{const error=Object.assign(new Error('REQUEST_TIMEOUT'),{code:'REQUEST_TIMEOUT'});reject(error);aborter.abort();},requestTimeoutMs);});
    try{
      const result=await Promise.race([(async()=>{
        const outside=await resolveJourneyOutdoorEndpoint(endpoint,{apiKey:routeApiKey,fetchImpl,signal:aborter.signal});
        if(!current())return null;
        const handoff=getIndoorHandoff({direction:snapshot.direction,coordinates:snapshot.indoorCoordinates});
        const origin=snapshot.direction==='departure'?outside:handoff;
        const destination=snapshot.direction==='departure'?handoff:outside;
        const road=await requestJourneyRoadRoute({origin,destination,apiKey:routeApiKey,fetchImpl,signal:aborter.signal,travelMode});
        if(!current())return null;
        let connection=getJourneyConnection({direction:snapshot.direction,indoorCoordinates:snapshot.indoorCoordinates,roadCoordinates:road.coordinates});
        // The Mappedin SDK does not expose cancellation for getDirections. A timed-out
        // SDK call may still run in the background: never pile up more such calls.
        if(!connection.connected && typeof resolveConnector==='function' && !connectorInFlight){
          const roadBoundary=snapshot.direction==='departure'?road.coordinates.at(-1):road.coordinates[0];
          try{
            // Off-graph outdoor endpoints can make SDK path finding extremely slow.
            // Keep a usable road route even if Mappedin cannot resolve this bridge.
            const job=Promise.resolve().then(()=>resolveConnector({direction:snapshot.direction,roadBoundary,handoff,signal:aborter.signal}));
            connectorInFlight=job;
            void job.then(
              ()=>{if(connectorInFlight===job)connectorInFlight=null;},
              ()=>{if(connectorInFlight===job)connectorInFlight=null;},
            );
            let connectorTimer;
            const connector=await Promise.race([
              job,
              new Promise((_,reject)=>{connectorTimer=setTimeout(()=>reject(new Error('CONNECTOR_TIMEOUT')),connectorTimeoutMs);}),
            ]).finally(()=>clearTimeout(connectorTimer));
            if(!current())return null;
            connection=getJourneyConnection({direction:snapshot.direction,indoorCoordinates:snapshot.indoorCoordinates,roadCoordinates:road.coordinates,connectorCoordinates:connector});
          }catch(error){if(aborter.signal.aborted)throw error;}
        }
        return {outside,road,connection};
      })(),timedOut]);
      if(!result||!current())return null;
      state.road=result.road;state.outdoorEndpoint=result.outside;
      state.travelMode=result.road.travelMode;
      state.connectorCoordinates=result.connection.connectorCoordinates||[];
      state.gapMeters=result.connection.gapMeters;state.connectionConnected=result.connection.connected;
      renderDirections();
      updateGapButton();
      const rendered=syncLayers();
      publishRoadStatus(rendered);
      if(input)input.value=typeof endpoint==='string'?result.outside.label:`${result.outside.latitude},${result.outside.longitude}`;
      await focus('all');
      return getState();
    }catch(error){
      if(epoch!==requestId||state!==snapshot||!validSnapshot())return null;
      if(error?.name==='AbortError' && error?.code!=='REQUEST_TIMEOUT')return null;
      state.phase='error';state.requestedTravelMode=state.travelMode;renderDirections();reportError(error);return getState();
    }finally{clearTimeout(timeout);if(epoch===requestId){pending=null;setBusy(false);}}
  }
  async function useLocation() {
    if(!validSnapshot()||!state.roadAllowed)return;
    selectedPlace=null;clearSuggestions();
    const token=++epoch;abortPending();setBusy(true);
    setStatus('Đang lấy vị trí của bạn…','loading');
    if(!geolocation){state.phase='awaiting-endpoint';setBusy(false);setStatus('Thiết bị không cung cấp GPS. Bạn có thể nhập địa chỉ hoặc tọa độ.','warning');return;}
    geolocation.getCurrentPosition(value=>{
      if(token!==epoch||!validSnapshot())return;
      void routeTo({latitude:value.coords.latitude,longitude:value.coords.longitude,label:'Vị trí của tôi'});
    },()=>{
      if(token!==epoch||!validSnapshot())return;
      state.phase='awaiting-endpoint';setBusy(false);setStatus('Không lấy được GPS. Bạn có thể nhập địa chỉ hoặc tọa độ để tiếp tục.','warning');
    },{enableHighAccuracy:false,timeout:7000,maximumAge:60000});
  }
  const routeToSelected=()=>routeTo(selectedPlace&&selectedPlace.label===input?.value?selectedPlace:input?.value);
  bind(input,'input',scheduleSuggestions);
  bind(input,'keydown',event=>{
    if(suggestions?.hidden||!suggestedPlaces.length)return;
    if(event.key==='ArrowDown'||event.key==='ArrowUp'){
      event.preventDefault();setActiveSuggestion(activeSuggestion+(event.key==='ArrowDown'?1:-1));
    }else if(event.key==='Enter'&&activeSuggestion>=0){event.preventDefault();choosePlace(activeSuggestion);}
    else if(event.key==='Escape'){clearSuggestions();}
  });
  bind(form,'submit',event=>{event.preventDefault();void routeToSelected();});
  bind(view,'language-change',()=>{if(state.journey||state.road)renderDirections();});
  bind(gps,'click',()=>{void useLocation();});
  bind(query('#full-journey-close'),'click',()=>{
    const coordinates=state.indoorCoordinates;invalidate();const token=epoch;
    if(coordinates.length)void focusCoordinates?.(coordinates,'indoor',{isCurrent:()=>epoch===token&&!disposed});
  });
  for(const [mode,button] of modeButtons)bind(button,'click',()=>{void (state.journey?setMode(mode):focus(mode));});
  bind(gapButton,'click',()=>{void focus('gap');});
  bind(toggle,'click',()=>{if(controls){controls.hidden=!controls.hidden;toggle.textContent=controls.hidden?'Thiết lập':'Thu gọn';toggle.setAttribute?.('aria-expanded',String(!controls.hidden));}});
  updateModes();
  if(controls)controls.hidden=true;
  if(form)form.hidden=true;
  if(toggle)toggle.hidden=true;
  return Object.freeze({open,displayJourney,setMode,setTravelMode,selectJourneyStep,preview,routeTo,routeToSelected,focus,useLocation,getState,getBasemapState:roadBasemap.getState,invalidate,close:invalidate,
    dispose(){invalidate();clearTimeout(alignmentTimer);boundMap?.off?.('sourcedata',refreshNativeRoads);boundMap?.off?.('moveend',refreshNativeRoads);roadBasemap.dispose();roadCredits?.remove();airArcs.dispose();disposed=true;bindings.forEach(unbind=>unbind());toolsPanel?.remove?.();boundMap?.off?.('style.load',refreshStyle);boundMap?.off?.('styledata',refreshStyle);mapView.off?.('outdoor-view-loaded',refreshStyle);mapView.off?.('outdoor-style-loaded',refreshStyle);}
  });
}
