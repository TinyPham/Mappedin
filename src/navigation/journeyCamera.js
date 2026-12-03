import {normalizeJourneyCoordinates} from './fullJourneyRouting.js';

const DEFAULT_REGION_METERS = 100000;
const EARTH_RADIUS_METERS = 6371000;

/**
 * SDK audit: installed @mappedin/mappedin-js 6.30.0, lib/esm/index.d.ts and
 * chunk-7WSSZSL2.js / chunk-NRL4CNJO.js. Camera.bounds returns a fresh snapshot;
 * there is NO public bounds setter or maxPanDistance option. Native gestures use
 * CameraSystem.updateCameraPosition's circular panBounds.radius clamp.
 *
 * This is an INTERNAL, feature-detected adapter, not a supported bounds API.
 * Paths.currentMap.renderer and its projection are present in the installed SDK.
 * Change only the radius: retain the SDK center, min/max vectors and all pitch,
 * elevation and gesture controls. PanBoundsSystem replaces bounds after geometry
 * updates and publishes camera-bounds-change synchronously, so reapply there.
 * No invisible geometry, per-frame recentering, or MapLibre camera calls.
 */
function nativePanAdapter(mapView) {
  try {
    const core = mapView.Paths?.currentMap?.renderer;
    const system = core?.getSystems?.().cameraSystem;
    const valid = bounds => bounds && Number.isFinite(bounds.radius) && bounds.radius >= 0 &&
      Number.isFinite(bounds.center?.x) && Number.isFinite(bounds.center?.y);
    if (!valid(system?.panBounds) || typeof core?.convertTo3DMapPosition !== 'function') return null;
    let observed, originalRadius, appliedRadius;
    return {
      project(point) {
        // Internal API takes latitude FIRST, unlike GeoJSON/MapLibre.
        const result = core.convertTo3DMapPosition(point.latitude, point.longitude, 0);
        if (!Number.isFinite(result?.x) || !Number.isFinite(result?.y)) throw new Error('JOURNEY_PROJECTION_UNAVAILABLE');
        return result;
      },
      apply(extent) {
        const bounds = system.panBounds;
        if (!valid(bounds)) return false;
        if (observed !== bounds || bounds.radius !== appliedRadius) {
          observed = bounds;
          originalRadius = bounds.radius;
        }
        const dx = Math.max(Math.abs(extent.minX-bounds.center.x), Math.abs(extent.maxX-bounds.center.x));
        const dy = Math.max(Math.abs(extent.minY-bounds.center.y), Math.abs(extent.maxY-bounds.center.y));
        const radius = Math.max(originalRadius, Math.hypot(dx, dy) + 1000);
        bounds.radius = appliedRadius = radius;
        return true;
      },
      restore() {
        if (system.panBounds === observed && observed.radius === appliedRadius) observed.radius = originalRadius;
      }
    };
  } catch {
    // SDK versions without this internal shape retain their original gestures.
    return null;
  }
}

function regionAround(center, radius) {
  const latitude = center.latitude*Math.PI/180, longitude = center.longitude*Math.PI/180;
  const angle = radius/EARTH_RADIUS_METERS;
  return [45,135,225,315].map(bearing => {
    const direction = bearing*Math.PI/180;
    const lat = Math.asin(Math.sin(latitude)*Math.cos(angle)+Math.cos(latitude)*Math.sin(angle)*Math.cos(direction));
    const lon = longitude+Math.atan2(Math.sin(direction)*Math.sin(angle)*Math.cos(latitude),Math.cos(angle)-Math.sin(latitude)*Math.sin(lat));
    return {latitude:lat*180/Math.PI, longitude:((lon*180/Math.PI+540)%360)-180};
  });
}

/**
 * Install once for the map's lifetime, immediately after show3dMap resolves.
 *
 * Integration (parent owns main/main-function/index.ts):
 *   const journeyCamera = installJourneyCameraPolicy({mapView, mapData});
 *   // Keep journeyCameraDepth's try/finally guard in focusCoordinates:
 *   await journeyCamera.focus(coordinates, mode, {isCurrent, screenOffsets});
 *   // After the LAST startup camera animation / minZoom assignment:
 *   await journeyCamera.focus(); // default 100 km combined outdoor/3D region
 *   // On map teardown, before mapView.destroy(): journeyCamera.dispose();
 *
 * expand(points) unions all points with the startup region, without moving the
 * camera. focus(points, 'all'|'road'|'road-step'|'gap'|'indoor', options) expands
 * then frames with public Camera.focusOn; no arguments frames the startup region.
 * Indoor focus changes to the first known floor and preserves every point's
 * floorId. All modes preserve current 3D pitch/bearing. options: isCurrent,
 * screenOffsets, duration (default 650ms). Return true if focus finishes current;
 * false if superseded/disposed. expand returns whether native pan was widened.
 * panStrategy is 'native-radius-adapter' or 'unavailable'; unavailable still
 * permits public programmatic focus but CANNOT promise outdoor user panning.
 *
 * Keep the controller's minZoom restoration: installing BEFORE its first open
 * makes its saved minimum 0. Do not dispose when a journey closes; floor changes
 * and native user pans must retain the widened region throughout map lifetime.
 *
 * Public experimental alternative at show3dMap creation:
 * outdoorView:{enabled:true,__EXPERIMENTAL_CameraControlsMode:'external'}.
 * Installed types warn: outdoor load failure leaves gestures noninteractive.
 * There is no public runtime mode setter; fallback requires destroying that view
 * and recreating with 'native'. This policy keeps native mode, including when
 * tiles fail, and does not toggle MapLibre handlers or depend on outdoor loading.
 * Parent auto-floor/startup/overview handlers must avoid automatic focus/reset
 * during full journeys (journeyCameraDepth alone only guards active animations).
 */
export function installJourneyCameraPolicy({mapView, mapData, regionRadiusMeters = DEFAULT_REGION_METERS}) {
  if (!mapView?.Camera || typeof mapView.createCoordinate !== 'function') throw new Error('JOURNEY_CAMERA_REQUIRED');
  if (!Number.isFinite(regionRadiusMeters) || regionRadiusMeters <= 0) throw new Error('INVALID_JOURNEY_REGION');
  const camera = mapView.Camera;
  const originalMinZoom = camera.minZoomLevel;
  const originalAutoMinZoom = camera.autoMinZoomLevel;
  const adapter = nativePanAdapter(mapView);
  const center = normalizeJourneyCoordinates([camera.bounds?.center ?? camera.center])[0];
  const startupRegion = regionAround(center, regionRadiusMeters);
  const extent = {minX:Infinity, minY:Infinity, maxX:-Infinity, maxY:-Infinity};
  let disposed = false, epoch = 0, floorWork = null, activeAnimation = null;
  let supported = false;

  function apply() {
    if (disposed) return;
    if (adapter) supported = adapter.apply(extent);
    // Manual minZoom also disables auto scene-derived minimum in SDK 6.30.
    if (camera.minZoomLevel !== 0 || camera.autoMinZoomLevel) camera.setMinZoomLevel(0);
  }

  function expand(coordinates) {
    if (disposed) return false;
    const points = normalizeJourneyCoordinates(coordinates);
    // Project the whole batch first, so invalid input cannot partially widen it.
    const projected = adapter ? points.map(point => adapter.project(point)) : [];
    for (const {x,y} of projected) {
      extent.minX = Math.min(extent.minX,x); extent.maxX = Math.max(extent.maxX,x);
      extent.minY = Math.min(extent.minY,y); extent.maxY = Math.max(extent.maxY,y);
    }
    apply();
    return supported;
  }

  function interrupt() {
    ++epoch;
    if (activeAnimation !== null) {
      activeAnimation = null;
      camera.cancelAnimation();
    }
  }

  /**
   * @param {readonly import('./fullJourneyRouting.js').JourneyPointInput[]} [coordinates]
   * @param {string} [mode] The supported camera modes are validated below.
   * @param {{isCurrent?: () => boolean, screenOffsets?: Partial<import('@mappedin/mappedin-js').InsetPadding>,
   *   duration?: number}} [options]
   */
  async function focus(coordinates = startupRegion, mode = 'all', {isCurrent = () => true, screenOffsets, duration = 650} = {}) {
    if (disposed || !isCurrent()) return false;
    const points = normalizeJourneyCoordinates(coordinates);
    if (!points.length) return false;
    if (!['all','road','road-step','gap','indoor'].includes(mode)) throw new Error('INVALID_JOURNEY_CAMERA_MODE');
    const floors = new Map((mapData?.getByType('floor') ?? []).map(floor => [floor.id,floor]));
    for (const point of points) {
      if (point.floorId && !floors.has(point.floorId)) throw new Error('UNKNOWN_JOURNEY_FLOOR');
    }
    interrupt();
    const token = epoch;
    const current = () => !disposed && token === epoch && isCurrent();
    // SDK floor work is not abortable. Serialize to stop an old setFloor from
    // completing AFTER a newer focus has already selected its own floor.
    if (floorWork) await floorWork.catch(() => {});
    if (!current()) return false;
    expand(points);
    const floor = mode === 'indoor' ? floors.get(points.find(point => point.floorId)?.floorId) : null;
    if (floor && mapView.currentFloor?.id !== floor.id) {
      const work = Promise.resolve(mapView.setFloor(floor));
      floorWork = work;
      try { await work; } finally { if (floorWork === work) floorWork = null; }
    }
    if (!current()) return false;
    apply();
    const targets = points.map(point => mapView.createCoordinate(point.latitude,point.longitude,
      floors.get(point.floorId) ?? mapView.currentFloor));
    activeAnimation = token;
    try {
      await camera.focusOn(targets, {
        minZoomLevel:0, maxZoomLevel:Math.min(camera.maxZoomLevel ?? 22, mode === 'indoor' ? 20 : 18),
        pitch:camera.pitch, bearing:camera.bearing, duration,
        ...(screenOffsets ? {screenOffsets} : {})
      });
      return current();
    } finally {
      if (activeAnimation === token) activeAnimation = null;
    }
  }

  expand(startupRegion);
  const subscriptions = [['camera-bounds-change',apply], ['floor-change',apply], ['user-interaction-start',interrupt]];
  for (const [name,callback] of subscriptions) mapView.on(name,callback);

  function dispose() {
    if (disposed) return;
    interrupt();
    disposed = true;
    for (const [name,callback] of subscriptions) mapView.off(name,callback);
    adapter?.restore();
    if (Number.isFinite(originalMinZoom)) camera.setMinZoomLevel(originalMinZoom);
    if (typeof originalAutoMinZoom === 'boolean') camera.setAutoMinZoomLevel(originalAutoMinZoom);
  }
  return Object.freeze({expand, focus, dispose, get panStrategy() {return supported ? 'native-radius-adapter' : 'unavailable';}});
}
