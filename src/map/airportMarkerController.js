import {getAviationMarkerPolicy, markerCoordinatesForFloor, arrivalBusAreaById} from './aviationMarkerPolicy.js';
import {markerPresentation} from './markerPresentation.js';
import {clusterAviationMarkers} from './aviationMarkerClustering.js';
import {transitAccessAreaById} from './transitAccessAreas.mjs';
import {frontageAreaById} from './frontageAreaMarkers.mjs';
import {GROUND_FLOOR_ID} from '../config/selectableFloors.js';
import {categoryIconPath} from './categoryIcon.js';

/**
 * Each rendered marker is anchored to one real POI, even at reduced detail.
 * @template {{id: string, mappedinId?: string, type?: string}} MapObject
 * @param {{
 *   mapView: Pick<import('@mappedin/mappedin-js').MapView,
 *     'Camera' | 'Labels' | 'Markers' | 'container' | 'createCoordinate' | 'currentFloor' |
 *     'getScreenCoordinateFromCoordinate' | 'on' | 'setFloor'>,
 *   objects: readonly MapObject[],
 *   getLocations: () => Record<string, import('./aviationMarkerPolicy.js').AviationMarkerLocation & {
 *     uiImage?: string | null, subCategoryIcon?: string | null,
 *   }> | null | undefined,
 *   getName: (object: MapObject) => string | null | undefined,
 *   getImage: (object: MapObject) => string | null | undefined,
 *   getCatalog?: () => {categories?: Array<{id: number, icon?: string}>, subcategories?: Array<{id: number, icon?: string}>},
 *   getGate: (id: string) => import('./aviationMarkerPolicy.js').AviationMarkerGate | null | undefined,
 *   getCheckin?: (id: string) => {island?: string | null} | null | undefined,
 *   getRequiredObjectIds?: () => readonly string[],
 *   getMarkerStyles?: () => Record<string, {markerAnchor?: {latitude: number, longitude: number} | null}> | null | undefined,
 *   overviewFloorId?: string,
 *   markerIdToObject: Map<string, MapObject>,
 *   onSelect: (object: MapObject, marker: null, event: MouseEvent | (Pick<MouseEvent,
 *     'clientX' | 'clientY' | 'preventDefault' | 'stopPropagation'> & {target: Element})) => void,
 * }} options
 */
export function createAirportMarkerController({mapView, objects, getLocations, getName, getImage, getCatalog = () => ({}),
  getGate, getCheckin = () => null, getRequiredObjectIds = () => [], getMarkerStyles = () => ({}), overviewFloorId,
  markerIdToObject, onSelect}) {
  const owned = new Map();
  let focusedId = null;
  let floorId = null, floorEntries = null, lastBucket = null, pendingFrame = null;
  const pointers = new Map();
  const pendingClicks = [];
  let gestureMoved = false;
  const isMapCanvas = target => target?.tagName === 'CANVAS' && target.closest?.('#mappedin-map');
  // Labels let native wheel/touch events reach the canvas. Track movement only
  // to distinguish an intentional tap from the click emitted after a gesture.
  document.addEventListener('pointerdown', event => {
    if (!isMapCanvas(event.target)) return;
    if (!pointers.size) gestureMoved = false;
    pointers.set(event.pointerId, {x:event.clientX,y:event.clientY});
    if (pointers.size > 1) gestureMoved = true;
  }, {capture:true,passive:true});
  const trackPointer = event => {
    const start = pointers.get(event.pointerId);
    if (start && Math.hypot(event.clientX-start.x,event.clientY-start.y)>8) gestureMoved = true;
  };
  document.addEventListener('pointermove', trackPointer, {capture:true,passive:true});
  document.addEventListener('pointerup', event => {
    trackPointer(event);
    if(pointers.has(event.pointerId)&&pointers.size===1&&isMapCanvas(event.target)){
      const element=markerAt(event),entry=element&&owned.get(element.dataset.airportKey),now=Date.now();
      pendingClicks.push({x:event.clientX,y:event.clientY,time:now,
        due:now+(event.pointerType==='touch'?300:0),gesture:gestureMoved,
        object:entry?.obj||null,sourceFloorId:entry?.sourceFloorId});
      if(pendingClicks.length>12)pendingClicks.shift();
    }
    pointers.delete(event.pointerId);
  }, {capture:true,passive:true});
  document.addEventListener('pointercancel', event => {
    if (pointers.has(event.pointerId)) gestureMoved = true;
    pointers.delete(event.pointerId);
  }, {capture:true,passive:true});
  const markerAt = event => {
    if (!isMapCanvas(event.target) || gestureMoved ||
      !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return null;
    for (const element of document.querySelectorAll('.airport-poi-marker[data-airport-key]')) {
      if (!owned.has(element.dataset.airportKey)) continue;
      if (element.checkVisibility && !element.checkVisibility({checkOpacity:true,checkVisibilityCSS:true})) continue;
      const style=getComputedStyle(element),rect=element.getBoundingClientRect();
      if (style.display==='none'||style.visibility==='hidden'||Number(style.opacity)===0) continue;
      if (rect.width>0 && rect.height>0 && event.clientX>=rect.x && event.clientX<=rect.x+rect.width &&
        event.clientY>=rect.y && event.clientY<=rect.y+rect.height) return element;
    }
    return null;
  };
  // A distinct bucket at 17 guarantees the label threshold is exact.
  const presentationZoom = zoom => zoom < 17 ? 16 : zoom <= 17.5 ? 17.5 :
    zoom >= 21.5 ? 21.5 : Math.floor(zoom * 2) / 2;
  // Include configured thresholds so even a fractional minZoom reconciles exactly.
  const busAreas = [...new Set(arrivalBusAreaById.values())];
  const bucket = zoom => `${presentationZoom(zoom)}:${busAreas.map(area => zoom >= area.markerMinZoom).join(',')}`;

  const choose = async (entry, event) => {
    if (entry.sourceFloorId !== mapView.currentFloor?.id) await mapView.setFloor(entry.sourceFloorId);
    // Select the displayed real POI; suppressed POIs are never click candidates.
    onSelect(entry.obj, null, event);
  };
  const pick = event => {
    // Pointer taps are resolved once through the SDK's map-click pipeline.
    // This DOM path is retained for focused markers and keyboard activation.
    const target = event.target.closest?.('.airport-poi-marker[data-airport-key]');
    const clicked = target && owned.get(target.dataset.airportKey);
    if (!clicked) return;
    event.preventDefault();
    event.stopPropagation();
    void choose(clicked, event);
  };
  document.addEventListener('click', pick, true);
  document.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const element = event.target.closest?.('.airport-poi-marker');
    if (!element) return;
    const rect = element.getBoundingClientRect();
    pick({target: element, clientX: rect.x + rect.width / 2,
      clientY: rect.y + rect.height / 2, preventDefault: () => event.preventDefault(),
      stopPropagation: () => event.stopPropagation()});
  }, true);

  function cancelPending() {
    if (pendingFrame !== null) { cancelAnimationFrame(pendingFrame); pendingFrame = null; }
  }
  function remove(key, entry) {
    markerIdToObject.delete(entry.marker.id);
    mapView.Markers.remove(entry.marker);
    owned.delete(key);
  }
  function clear() {
    cancelPending();
    pointers.clear();gestureMoved=false;
    // A delayed SDK touch click may still arrive after navigation/floor cleanup.
    for(const click of pendingClicks){click.object=null;click.gesture=true;}
    for (const [key, entry] of owned) remove(key, entry);
    floorEntries = null;
    floorId = null;
    lastBucket = null;
  }
  function syncFloor() {
    const current = mapView.currentFloor?.id || null;
    if (current === floorId) return;
    for (const [key, entry] of owned) remove(key, entry);
    floorId = current;
    floorEntries = null;
    lastBucket = null;
    if (current && current !== overviewFloorId) mapView.Labels.removeAll();
  }
  function collectFloorEntries() {
    if (!floorId || floorId === overviewFloorId) return [];
    const locations = getLocations() || {}, requiredObjectIds = getRequiredObjectIds(), markerStyles = getMarkerStyles() || {};
    const catalog = getCatalog();
    const entries = [];
    for (const obj of objects) {
      const accessArea = transitAccessAreaById.get(obj.id);
      const frontageArea = frontageAreaById.get(obj.id);
      const arrivalBusArea = arrivalBusAreaById.get(obj.id);
      const area = accessArea || frontageArea || arrivalBusArea;
      if (area && area.floorId !== floorId) continue;
      let coordinates = markerCoordinatesForFloor(obj, floorId, overviewFloorId);
      if (!coordinates.length) continue;
      const anchor = frontageArea && (markerStyles[obj.id]?.markerAnchor || frontageArea.anchor);
      if (Number.isFinite(anchor?.latitude) && Number.isFinite(anchor?.longitude)) {
        // Move only the rendered pin; leave the source object's routing anchor intact.
        coordinates = [{...coordinates[0], latitude:anchor.latitude, longitude:anchor.longitude}];
      }
      const name = getName(obj);
      if (!name) continue;
      const location = locations[obj.id] || locations[obj.mappedinId];
      const policy = getAviationMarkerPolicy(obj, location,
        {zoom: mapView.Camera.zoomLevel, gate: getGate(obj.id), requiredObjectIds});
      const singleMarkerGroup = arrivalBusArea?.id || (floorId === 'm_1523f7dcde647c40' &&
        Number(location?.subCategoryId ?? location?.SubCategoryID) === 135 &&
        String(obj.id || '').startsWith('o_')
        ? 'intl-security-customs-3f'
        : null);
      const iconPath = arrivalBusArea?.iconPath || (area ? (location?.uiImage || area.icon) :
        (categoryIconPath(obj, location, floorId, catalog) || getImage(obj)));
      const icon = iconPath ? (iconPath.startsWith('/') || /^https?:/.test(iconPath) ?
        iconPath : `/icon-category/${iconPath}`) : null;
      for (const coordinate of coordinates) {
        entries.push({obj, name, location, icon, policy, coordinate, checkin: getCheckin(obj.id), singleMarkerGroup});
      }
    }
    return entries;
  }
  function reconcile(rawZoom) {
    lastBucket = bucket(rawZoom);
    const zoom = presentationZoom(rawZoom);
    const visibleEntries = (floorEntries || []).filter(entry => rawZoom >= entry.policy.markerMinZoom);
    const clustered = clusterAviationMarkers(visibleEntries, {zoom, floorId, overviewFloorId});
    const desired = new Map();
    const ground = floorId === GROUND_FLOOR_ID;
    for (const group of clustered) {
      const focused = ground && focusedId && group.members.find(member => member.obj.id === focusedId);
      const entry = focused ? {...group, ...focused} : group;
      const {obj, name, icon, policy, coordinate, members, key} = entry;
      const sourceFloorId = coordinate.sourceFloorId || coordinate.floorId;
      const html = markerPresentation({name, icon, policy, sourceFloorId,
        ownershipKey: key, memberCount: members.length,
        checkinIsland: entry.checkin?.island || '', showLabel: zoom >= 17, zoom});
      // The SDK wrapper stays at the geographic anchor while CSS lifts its child.
      // Native gestures pass through the wrapper and visible marker. Our
      // delegated click hit test retains selection at the raised label position.
      // GF geometry can obscure services even when zoomed in. Keep normal collision
      // ranking at a distance and for unassigned stairs next to existing lifts.
      const showDetail = ground && zoom >= 19 && icon && !policy.required && !policy.iconOnly;
      const rank = focused ? 'always-visible' : showDetail ? 'high' : policy.rank;
      const options = {interactive: false, rank,
        occlude: !ground && policy.occlude, dynamicResize: policy.dynamicResize,
        placement: showDetail ? ['center','top','bottom'] : ['center'], lowPriorityPin: {enabled: false}};
      const signature = JSON.stringify([html, coordinate.latitude, coordinate.longitude,
        sourceFloorId, options.rank, options.occlude, options.dynamicResize]);
      desired.set(key, {...entry, obj, members, sourceFloorId, html, options, signature});
    }
    for (const [key, entry] of owned) {
      if (desired.get(key)?.signature !== entry.signature) remove(key, entry);
    }
    for (const [key, entry] of desired) {
      const existing = owned.get(key);
      if (existing) {
        existing.members = entry.members;
        existing.obj = entry.obj;
        markerIdToObject.set(existing.marker.id, entry.obj);
        continue;
      }
      try {
        const point = mapView.createCoordinate(entry.coordinate.latitude,
          entry.coordinate.longitude, mapView.currentFloor);
        const marker = mapView.Markers.add(point, entry.html, entry.options);
        markerIdToObject.set(marker.id, entry.obj);
        owned.set(key, {...entry, marker});
      } catch (error) {
        console.warn('[Airport markers] Anchor unavailable', entry.obj.id, error?.message);
      }
    }
  }
  function refresh() {
    cancelPending();
    syncFloor();
    floorEntries = collectFloorEntries();
    reconcile(mapView.Camera.zoomLevel);
  }
  mapView.on('camera-change', () => {
    const targetBucket = bucket(mapView.Camera.zoomLevel);
    if (mapView.currentFloor?.id === floorId && targetBucket === lastBucket) return;
    if (pendingFrame !== null) return;
    pendingFrame = requestAnimationFrame(() => {
      pendingFrame = null;
      syncFloor();
      if (floorEntries === null) floorEntries = collectFloorEntries();
      const nextBucket = bucket(mapView.Camera.zoomLevel);
      if (nextBucket !== lastBucket) reconcile(mapView.Camera.zoomLevel);
    });
  });
  const resolveMapClick = event => {
    // SDK 6.9 only retains {button}, not the DOM target or pointer coordinates.
    // Match its scene hit back to the interaction captured at pointerup. Touch
    // browsers can emit immediately or ~300ms later; retain the selected object
    // across camera/LOD changes and consume compatibility callbacks only once.
    const pointer=event?.originalEvent||event?.pointerEvent||event;
    if(pointer?.target&&!isMapCanvas(pointer.target))return null;
    let point=Number.isFinite(pointer?.clientX)?{x:pointer.clientX,y:pointer.clientY}:null;
    if(!point&&event?.coordinate){
      try{
        const projected=mapView.getScreenCoordinateFromCoordinate(event.coordinate);
        const rect=mapView.container.getBoundingClientRect();
        point={x:projected.x+rect.left,y:projected.y+rect.top};
      }catch{return null;}
    }
    if(!point)return null;
    const now=Date.now();
    const score=click=>Math.min(now-click.time,Math.abs(now-click.due))+(click.consumed?100:0);
    const candidates=pendingClicks.map((click,index)=>({click,index})).filter(({click})=>
      now-click.time<2000&&(now-click.time<80||click.due<=now+40)&&
      (!click.gesture||now-click.time<80||Math.abs(now-click.due)<100)&&
      Math.hypot(click.x-point.x,click.y-point.y)<12);
    candidates.sort((a,b)=>score(a.click)-score(b.click)||Number(a.click.gesture)-Number(b.click.gesture));
    const index=candidates[0]?.index??-1;
    if(index<0)return null;
    const click=pendingClicks[index];
    if(click.consumed)return {gesture:true,object:null};
    click.consumed=true;
    return click;
  };
  function setFocusedId(id) {
    if (focusedId === id) return;
    focusedId = id;
    if (floorEntries && floorId === GROUND_FLOOR_ID && mapView.currentFloor?.id === floorId) {
      reconcile(mapView.Camera.zoomLevel);
    }
  }
  return {refresh, clear, setFocusedId, resolveMapClick, count: () => owned.size};
}
