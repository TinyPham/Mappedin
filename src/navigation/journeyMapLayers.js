const KINDS = ['satellite', 'terrain', 'traffic', 'routing'];
const VIEW_EVENTS = ['outdoor-view-loaded', 'outdoor-style-loaded'];
// Source loading can finish without another styledata event. Idle is also a
// fallback for native implementations that omit the final sourcedata event.
const MAP_EVENTS = ['load', 'style.load', 'styledata', 'sourcedata', 'sourcedataloading', 'idle'];
const LABELS = {street:'Street (Mappedin)', satellite:'Satellite', terrain:'Terrain (hillshade)', routing:'Street (TomTom)'};
const TOMTOM = {text:'© TomTom', url:'https://www.tomtom.com/legal/'};
const MAXAR = {text:'© Maxar', url:'https://www.maxar.com/'};
const LEGEND = {
  provider:'TomTom', style:'relative0', unit:'current speed / free-flow speed',
  entries:[
    {label:'Road closed', color:'#C1272D', dashColor:'#F2F2F2'},
    {label:'Below 15% of free-flow speed', color:'#E70704', dashColor:'#CC0704'},
    {label:'15–35% of free-flow speed', color:'#F18237', dashColor:'#EC6736'},
    {label:'35–75% of free-flow speed', color:'#F1BF40', dashColor:'#F1A828'},
    {label:'At least 75% of free-flow speed', color:'#2EAB30', dashColor:null},
  ],
  note:'Uncolored roads have unknown coverage or no data; absence of color does not mean clear traffic.',
};
const fail = (code, httpStatus) => Object.assign(new Error(code), {code, ...(httpStatus ? {httpStatus} : {})});
const reason = error => ({code:error?.code || 'tile-unavailable',
  ...(Number.isInteger(error?.httpStatus) ? {httpStatus:error.httpStatus} : {})});
const copy = value => JSON.parse(JSON.stringify(value));

/**
 * Optional overlays on the SAME Mappedin MapView. Never owns a camera or style.
 * Setters/refresh return Promise<State>; getState is a detached, synchronous snapshot.
 * onStatus(State) fires only when public state changes, never with URLs/credentials.
 * Render state.attributions alongside the existing Mappedin attribution in parent UI.
 * beforeLayerId may name an additional protected overlay; native/route anchors still win.
 */
export function createJourneyMapLayers({
  mapView, apiKey='', fetchImpl=globalThis.fetch?.bind(globalThis), onStatus,
  decodeImageImpl=globalThis.createImageBitmap?.bind(globalThis),
  requestTimeoutMs=8000, beforeLayerId, routingTileTemplate, routingRetryDelayMs=500,
} = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  const timeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0 ? requestTimeoutMs : 8000;
  const ids = Object.fromEntries(KINDS.map(kind => [kind, {source:`journey-map-${kind}-source`, layer:`journey-map-${kind}-layer`}]));
  const capability = Object.fromEntries(KINDS.map(kind => [kind, {status:'unchecked', error:null}]));
  const pending = new Map(), owned = new Map(), streetVisibility = new Map(), routingFailures=new Set();
  let requestedBasemap='street', trafficRequested=false, basemap='street', trafficEnabled=false;
  let routingRetryTimer=null,routingRetries=0;
  let boundMap=null, mapBindings=[], disposed=false, syncing=false, lastPublished='';

  function nativeMap() {try {return mapView?.Outdoor?.map || null;} catch {return null;}}
  function support() {
    if (!mapView?.Outdoor) return 'unsupported';
    const map = nativeMap();
    if (!map) return 'waiting';
    return ['getSource','getLayer','addSource','addLayer','removeSource','removeLayer','on','off']
      .every(method => typeof map[method] === 'function') ? 'supported' : 'unsupported';
  }
  function phase(kind, active) {
    if (!kind) return 'ready';
    if (capability[kind].status === 'unavailable') return 'unavailable';
    if (capability[kind].status === 'checking') return 'checking';
    if(kind==='routing'&&capability[kind].error)return routingRetryTimer||routingRetries<2?'loading':'unavailable';
    if (active && typeof boundMap?.isSourceLoaded === 'function' && boundMap.getSource(ids[kind].source)) {
      try {if (!boundMap.isSourceLoaded(ids[kind].source)) return 'loading';} catch {return 'loading';}
    }
    return active ? 'ready' : 'waiting';
  }
  function getState() {
    const selection = requestedBasemap === 'street' ? null : requestedBasemap;
    const attributions = [];
    if (basemap !== 'street' || trafficEnabled) attributions.push(TOMTOM);
    if (basemap === 'satellite') attributions.push(MAXAR);
    return copy({
      basemap, requestedBasemap, basemapLabel:LABELS[basemap],
      basemapStatus:phase(selection, basemap === requestedBasemap),
      basemapError:selection ? capability[selection].error : null,
      trafficRequested, trafficEnabled,
      trafficStatus:trafficRequested ? phase('traffic', trafficEnabled) : 'disabled',
      trafficError:trafficRequested ? capability.traffic.error : null,
      trafficCoverage:'unknown', trafficLegend:trafficEnabled ? LEGEND : null,
      attributions, capabilities:capability, disposed,
    });
  }
  function publish() {
    if (disposed) return;
    const state = getState(), signature = JSON.stringify(state);
    if (signature === lastPublished) return;
    lastPublished = signature;
    // A UI callback must not turn a successful layer installation into a tile failure.
    try {onStatus?.(state);} catch { /* Observer owns its errors. */ }
  }
  function unavailable(kind, error) {
    capability[kind] = {status:'unavailable', error:reason(error)};
  }
  function remove(kind, map=boundMap) {
    const record = owned.get(kind);
    if (!map || !record) return;
    const id = ids[kind];
    try {if (record.layer && map.getLayer(id.layer) === record.layer) map.removeLayer(id.layer);} catch { /* Map may be tearing down. */ }
    try {if (record.source && map.getSource(id.source) === record.source) map.removeSource(id.source);} catch { /* Map may be tearing down. */ }
    owned.delete(kind);
  }
  function bindMap() {
    const next = nativeMap();
    if (next === boundMap) return;
    clearTimeout(routingRetryTimer);routingRetryTimer=null;routingRetries=0;routingFailures.clear();
    for (const unbind of mapBindings) unbind();
    mapBindings = [];
    // Removal can fire styledata; do it inside the mutation guard as well.
    const wasSyncing = syncing; syncing = true;
    for (const kind of KINDS) remove(kind);
    syncing = wasSyncing;
    restoreStreetVisibility(boundMap);
    boundMap = next;
    basemap = 'street'; trafficEnabled = false;
    if (support() !== 'supported') return;
    const map = boundMap;
    const tileKey=event=>event?.coord?.key??event?.tile?.tileID?.key;
    const onStyle = event => {
      if(event?.sourceId===ids.routing.source&&event?.tile?.state==='loaded'){const key=tileKey(event);if(key!=null)routingFailures.delete(key);}
      if(event?.sourceId===ids.routing.source&&(event?.sourceDataType==='content'||event?.tile?.state==='loaded')&&routingFailures.size===0&&map.isSourceLoaded?.(ids.routing.source)){
        capability.routing.error=null;clearTimeout(routingRetryTimer);routingRetryTimer=null;
      }
      if (!disposed && !syncing && boundMap === map) void refresh();
    };
    const onError = event => {
      if (disposed || boundMap !== map || nativeMap() !== map) return;
      const sourceId = event?.sourceId || event?.source?.id || event?.error?.sourceId;
      const kind = KINDS.find(value => ids[value].source === sourceId && owned.has(value));
      if (!kind) return; // Native/route/network errors are not evidence against our sources.
      const status = event?.error?.status || event?.error?.statusCode;
      if(kind==='routing'&&status!==401&&status!==403){
        routingFailures.add(tileKey(event)??'*');
        capability.routing.error=reason(fail('tile-error',status));
        if(!routingRetryTimer&&routingRetries<2&&typeof map.getSource(ids.routing.source)?.setTiles==='function'){
          routingRetries++;
          routingRetryTimer=setTimeout(()=>{
            routingRetryTimer=null;
            if(disposed||boundMap!==map||requestedBasemap!=='routing')return;
            routingFailures.clear();
            try{map.getSource(ids.routing.source)?.setTiles([tileTemplate('routing')]);}catch{}
            publish();
          },Math.max(1,Math.min(10000,routingRetryDelayMs))*routingRetries);
        }else if(!routingRetryTimer)routingRetries=2;
        publish();return;
      }
      unavailable(kind, fail(status === 401 || status === 403 ? 'unauthorized' : 'tile-error', status));
      cancel(kind, false);
      if (!syncing) {syncLayers(); publish();}
    };
    for (const event of MAP_EVENTS) {
      map.on(event, onStyle); mapBindings.push(() => map.off(event, onStyle));
    }
    map.on('error', onError); mapBindings.push(() => map.off('error', onError));
  }
  function anchor(map) {
    const layers = map.getStyle?.()?.layers;
    if (Array.isArray(layers)) {
      const layer = layers.find(item => item.id === 'mappedin' || item.type === 'custom' ||
        item.id === beforeLayerId || item.id.startsWith('full-journey-') || item.source === 'full-journey-road');
      if (layer) return layer.id;
    }
    if (map.getLayer('mappedin')) return 'mappedin';
    if (beforeLayerId && map.getLayer(beforeLayerId)) return beforeLayerId;
    // Never append above an unknown native/model stack while its style is loading.
    return null;
  }
  function restoreStreetVisibility(map) {
    for (const [id,record] of streetVisibility) {
      try {if(map?.getLayer(id)===record.layer)map.setLayoutProperty(id,'visibility',record.visibility??null);} catch {}
    }
    streetVisibility.clear();
  }
  function syncStreetVisibility(map) {
    if(requestedBasemap!=='routing'||capability.routing.status==='unavailable'){restoreStreetVisibility(map);return;}
    if(typeof map.setLayoutProperty!=='function')return;
    // Keep the native landcover/model stack alive. Only the incompatible OSM
    // transport geometry and its labels are replaced by the routing provider.
    for(const layer of map.getStyle?.()?.layers||[]){
      if(layer.source!=='osm'||!['transportation','transportation_name'].includes(layer['source-layer']))continue;
      const current=map.getLayer(layer.id),previous=streetVisibility.get(layer.id);
      if(!previous||previous.layer!==current)streetVisibility.set(layer.id,{layer:current,visibility:map.getLayoutProperty(layer.id,'visibility')});
      if(map.getLayoutProperty(layer.id,'visibility')!=='none')map.setLayoutProperty(layer.id,'visibility','none');
    }
  }
  function tileTemplate(kind) {
    const query = `key=${encodeURIComponent(key)}`;
    if (kind === 'traffic') return `https://api.tomtom.com/traffic/map/4/tile/flow/relative0/{z}/{x}/{y}.png?${query}&tileSize=256`;
    if (kind === 'routing' && routingTileTemplate) return routingTileTemplate;
    if (kind === 'routing') return `https://api.tomtom.com/map/1/tile/basic/main/{z}/{x}/{y}.png?${query}&tileSize=512`;
    return `https://api.tomtom.com/map/1/tile/${kind === 'satellite' ? 'sat' : 'hill'}/main/{z}/{x}/{y}.${kind === 'satellite' ? 'jpg' : 'png'}?${query}`;
  }
  function sourceSpec(kind) {
    return {type:kind === 'terrain' ? 'raster-dem' : 'raster',
      // Validate and render against the same reachable host. Subdomain sharding
      // can stall all visible raster requests even when the api.tomtom.com probe passes.
      tiles:[tileTemplate(kind)],
      // TomTom hill tiles contain 512 data pixels plus a one-pixel DEM border.
      tileSize:kind === 'terrain' || kind === 'routing' ? 512 : 256, minzoom:0,
      maxzoom:kind === 'terrain' ? 13 : kind === 'satellite' ? 19 : 22,
      ...(kind === 'terrain' ? {encoding:'mapbox'} : {}),
      attribution:kind === 'satellite' ? '© TomTom © Maxar' : '© TomTom'};
  }
  function install(kind, before) {
    const map = boundMap, id = ids[kind];
    let record = owned.get(kind);
    const source = map.getSource(id.source), layer = map.getLayer(id.layer);
    if ((source && source !== record?.source) || (layer && layer !== record?.layer)) throw fail('layer-id-conflict');
    if (!record) {record = {}; owned.set(kind, record);}
    if (!source) {map.addSource(id.source, sourceSpec(kind)); record.source = map.getSource(id.source);}
    if (capability[kind].status !== 'available') {remove(kind); return false;}
    if (!layer) {
      map.addLayer({id:id.layer, type:kind === 'terrain' ? 'hillshade' : 'raster', source:id.source,
        paint:kind === 'terrain' ? {'hillshade-exaggeration':0.5} :
          {'raster-opacity':1, 'raster-fade-duration':0}}, before);
      record.layer = map.getLayer(id.layer);
    }
    // Later route/model insertion can change ordering without replacing the style.
    const layers = map.getStyle?.()?.layers;
    if (layers && layers.findIndex(item => item.id === id.layer) > layers.findIndex(item => item.id === before)) {
      if (typeof map.moveLayer !== 'function') throw fail('layer-order-unsupported');
      map.moveLayer(id.layer, before);
    }
    if (capability[kind].status !== 'available') {remove(kind); return false;}
    return Boolean(map.getLayer(id.layer));
  }
  function syncLayers() {
    if (disposed || syncing) return;
    syncing = true;
    try {
      const map = boundMap;
      const wanted = kind => capability[kind].status === 'available' &&
        (kind === 'traffic' ? trafficRequested : kind === requestedBasemap);
      for (const kind of KINDS) if (!wanted(kind)) remove(kind);
      basemap = 'street'; trafficEnabled = false;
      if (!map || support() !== 'supported') return;
      // Retain cached/parent TomTom tiles during camera changes instead of
      // hiding the entire provider whenever one new tile is pending.
      syncStreetVisibility(map);
      if (map.isStyleLoaded?.() === false && !(requestedBasemap==='routing'&&routingTileTemplate)) {
        // isStyleLoaded also waits for source tiles. Existing overlays remain
        // visible during that interval, including their attribution and legend.
        for (const kind of KINDS) {
          const record = owned.get(kind);
          if (wanted(kind) && record?.layer && map.getLayer(ids[kind].layer) === record.layer) {
            if (kind === 'traffic') trafficEnabled = true; else basemap = kind;
          }
        }
        return;
      }
      const before = anchor(map);
      if (!before) return;
      // Traffic sits over imagery/hillshade and beneath native geometry and route overlays.
      for (const kind of ['traffic', requestedBasemap]) {
        if (!KINDS.includes(kind) || !wanted(kind)) continue;
        try {
          const under = kind !== 'traffic' && trafficEnabled ? ids.traffic.layer : before;
          if (install(kind, under)) {
            if (kind === 'traffic') trafficEnabled = true; else basemap = kind;
          }
        } catch (error) {
          unavailable(kind, fail(error?.code || 'layer-unavailable')); remove(kind);
        }
      }
      syncStreetVisibility(map);
    } catch { /* A transitional native style retries on its next load/style event. */ }
    finally {syncing = false;}
  }
  function representativeURL(kind) {
    let center, zoom;
    try {center = boundMap?.getCenter?.(); zoom = boundMap?.getZoom?.();} catch { /* World tile fallback. */ }
    const max = kind === 'terrain' ? 13 : kind === 'satellite' ? 19 : 22;
    const z = Number.isFinite(zoom) ? Math.max(0, Math.min(max, Math.floor(zoom))) : 0;
    const count = 2 ** z;
    const lng = Number.isFinite(center?.lng) ? ((center.lng + 180) % 360 + 360) % 360 - 180 : 0;
    const lat = Number.isFinite(center?.lat) ? Math.max(-85.05112878, Math.min(85.05112878, center.lat)) : 0;
    const radians = lat * Math.PI / 180;
    const x = Math.min(count - 1, Math.floor((lng + 180) / 360 * count));
    const y = Math.max(0, Math.min(count - 1, Math.floor((1 - Math.asinh(Math.tan(radians)) / Math.PI) / 2 * count)));
    return tileTemplate(kind).replace('{z}', z).replace('{x}', x).replace('{y}', y);
  }
  async function validateTile(kind, signal) {
    const response = await fetchImpl(representativeURL(kind), {method:'GET', signal, credentials:'omit',
      headers:{Accept:kind === 'satellite' ? 'image/jpeg' : 'image/png'}});
    if (!response?.ok) throw fail(response?.status === 401 || response?.status === 403 ? 'unauthorized' : 'http-error', response?.status);
    const type = response.headers?.get?.('content-type')?.split(';')[0]?.trim()?.toLowerCase();
    if (type !== (kind === 'satellite' ? 'image/jpeg' : 'image/png')) throw fail('invalid-tile');
    const bytes = new Uint8Array(await response.arrayBuffer());
    const valid = kind === 'satellite'
      ? bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes.at(-2) === 255 && bytes.at(-1) === 217
      : bytes.length >= 24 && [137,80,78,71,13,10,26,10].every((byte,i) => bytes[i] === byte);
    if (!valid) throw fail('invalid-tile');
    // MIME/signature checks cannot prove the image is decodable. Decode the
    // same single probe response locally; no second network request is needed.
    let bitmap;
    try {
      bitmap = await decodeImageImpl(new Blob([bytes], {type}));
      if (!(bitmap?.width > 0 && bitmap?.height > 0)) throw fail('invalid-tile');
    } catch {throw fail('invalid-tile');}
    finally {bitmap?.close?.();}
  }
  function cancel(kind, reset=true) {
    const task = pending.get(kind);
    if (!task) return;
    pending.delete(kind); task.abort.abort(); task.reject(fail('cancelled'));
    if (reset && capability[kind].status === 'checking') capability[kind] = {status:'unchecked', error:null};
  }
  function probe(kind) {
    if (pending.has(kind)) return pending.get(kind).promise;
    if (capability[kind].status !== 'unchecked') return Promise.resolve();
    const relay=kind==='routing'&&routingTileTemplate;
    const problem = !key && !relay ? 'missing-key' : support() === 'unsupported' ? 'native-map-unsupported' :
      !relay && typeof fetchImpl !== 'function' ? 'fetch-unavailable' :
      !relay && typeof decodeImageImpl !== 'function' ? 'image-decoder-unavailable' : null;
    if (problem) {unavailable(kind, fail(problem)); return Promise.resolve();}
    if (support() === 'waiting') return Promise.resolve();
    if(relay){capability[kind]={status:'available',error:null};return Promise.resolve();}
    capability[kind] = {status:'checking', error:null};
    const task = {abort:new AbortController()};
    const cancelled = new Promise((_, reject) => {task.reject = reject;});
    const timer = setTimeout(() => {task.reject(fail('timeout')); task.abort.abort();}, timeoutMs);
    pending.set(kind, task);
    task.promise = Promise.race([validateTile(kind, task.abort.signal), cancelled]).then(() => {
      if (!disposed && pending.get(kind) === task) capability[kind] = {status:'available', error:null};
    }, error => {
      if (!disposed && pending.get(kind) === task) unavailable(kind, fail(error?.code || 'network-error', error?.httpStatus));
    }).finally(() => {
      clearTimeout(timer);
      if (pending.get(kind) === task) pending.delete(kind);
      if (!disposed) {bindMap(); syncLayers(); publish();}
    });
    return task.promise;
  }
  function refresh() {
    if (disposed) return Promise.resolve(getState());
    bindMap();
    const jobs = [];
    if (requestedBasemap !== 'street') jobs.push(probe(requestedBasemap));
    if (trafficRequested) jobs.push(probe('traffic'));
    syncLayers(); publish();
    return Promise.all(jobs).then(getState);
  }
  function setBasemap(value) {
    if (disposed) return Promise.resolve(getState());
    if (!['street','satellite','terrain','routing'].includes(value)) throw new RangeError('Unsupported journey basemap');
    if (value !== requestedBasemap && requestedBasemap !== 'street') cancel(requestedBasemap);
    const explicitRetry=value==='routing'&&value===requestedBasemap&&capability.routing.error;
    if(explicitRetry||value!==requestedBasemap){routingFailures.clear();clearTimeout(routingRetryTimer);routingRetryTimer=null;routingRetries=0;}
    if(value==='routing'&&requestedBasemap!=='routing')capability.routing.error=null;
    if(explicitRetry){capability.routing.error=null;try{boundMap?.getSource(ids.routing.source)?.setTiles?.([tileTemplate('routing')]);}catch{}}
    requestedBasemap = value;
    if (value !== 'street' && capability[value].status === 'unavailable') capability[value] = {status:'unchecked', error:null};
    return refresh();
  }
  function setTrafficEnabled(enabled) {
    if (disposed) return Promise.resolve(getState());
    trafficRequested = Boolean(enabled);
    if (!trafficRequested) cancel('traffic');
    else if (capability.traffic.status === 'unavailable') capability.traffic = {status:'unchecked', error:null};
    return refresh();
  }
  const onView = () => {void refresh();};
  for (const event of VIEW_EVENTS) mapView?.on?.(event, onView);
  bindMap(); publish();
  return Object.freeze({setBasemap, setTrafficEnabled, getState, refresh,
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(routingRetryTimer);routingRetryTimer=null;
      for (const event of VIEW_EVENTS) mapView?.off?.(event, onView);
      for (const unbind of mapBindings) unbind();
      mapBindings = [];
      for (const kind of KINDS) {cancel(kind); remove(kind);}
      restoreStreetVisibility(boundMap);
      boundMap = null; basemap = 'street'; trafficEnabled = false;
    },
  });
}
