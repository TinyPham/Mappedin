const DEFAULT_COLOR = '#00CCAA';
const TARGET_PIXELS = 64;
// Meter dimensions from the supplied GLBs' root-node extras.dimensions.
// The assets are Y-up, face -Z and have their feet/wheels centered at y=0.
const DIMENSIONS = {
  pedestrian: [.88, 1.84, 1.28],
  motorcycle: [.756, 1.82, 2.26],
  car: [1.66, 1.3125, 2.731],
};
const EVENTS = ['camera-change', 'camera-bounds-change', 'camera-screen-offsets-change',
  'floor-change', 'resize', 'post-render', 'outdoor-view-loaded'];
const finitePoint = value => value && Number.isFinite(value.x) && Number.isFinite(value.y);
const separation = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const detachedPoint = value => value ? Object.freeze({x: value.x, y: value.y}) : null;
const validCoordinate = value => value && Number.isFinite(value.latitude) &&
  Number.isFinite(value.longitude) && Math.abs(value.latitude) <= 90 && Math.abs(value.longitude) <= 180;

/**
 * SDK-native traveler; no DOM, asset imports, asynchronous work or global removals.
 * modelUrls maps pedestrian/motorcycle/car to GLB URLs. update(frame, guard?) is
 * synchronous (and awaitable): true means a native model handled the frame; false
 * lets the parent use its SVG fallback. guard is the playback signal/isCurrent/
 * commit contract. It gates this update, not later paused-camera maintenance.
 *
 * Road altitude is calibrated to Outdoor.map.project([longitude, latitude]) using
 * floorless SDK projection probes with absolute verticalOffset. No outdoor view
 * means native altitude 0. Indoors use the coordinate floor's LIVE state.altitude,
 * resolved with getFloor(id), currentFloor, or getMapData().getById('floor', id).
 * Unknown indoor floors fail instead of inheriting the selected floor.
 *
 * clear() removes only this model/listeners and permits reuse; dispose() is final.
 * getState() contains detached/frozen diagnostics, including the native projected
 * foot, outdoor target and pixel error. It never returns SDK objects. GLB loading
 * remains SDK-owned: a removed model is never re-added by a promise here.
 * Verified against installed @mappedin/mappedin-js 6.30.0 types/implementation.
 */
export function createJourneyTravelerVisual({mapView, modelUrls = {},
  getColor = () => DEFAULT_COLOR, getFloor} = {}) {
  const supported = Boolean(mapView?.Models && typeof mapView.Models.add === 'function' &&
    typeof mapView.Models.remove === 'function' && typeof mapView.updateState === 'function' &&
    typeof mapView.createCoordinate === 'function');
  let model = null, latest = null, applied = null, error = null;
  let disposed = false, subscribed = false, painting = false, pending = false, epoch = 0;

  function floorFor(id) {
    const supplied = getFloor?.(id);
    if (supplied?.id === id) return supplied;
    if (mapView.currentFloor?.id === id) return mapView.currentFloor;
    return mapView.getMapData?.()?.getById('floor', id);
  }
  function floorAltitude(floor) {
    if (!floor || typeof mapView.getState !== 'function') return null;
    const altitude = mapView.getState(floor)?.altitude;
    return Number.isFinite(altitude) ? altitude : null;
  }
  function project(point, altitude) {
    if (typeof mapView.getScreenCoordinateFromCoordinate !== 'function') return null;
    try {
      const result = mapView.getScreenCoordinateFromCoordinate(mapView.createCoordinate({
        latitude: point.latitude, longitude: point.longitude, verticalOffset: altitude,
      }));
      return finitePoint(result) ? {x: result.x, y: result.y} : null;
    } catch {return null;}
  }
  function outdoorPoint(point) {
    try {
      const result = mapView.Outdoor?.map?.project([point.longitude, point.latitude]);
      return finitePoint(result) ? {x: result.x, y: result.y} : null;
    } catch {return null;}
  }
  function roadPlane(point) {
    const target = outdoorPoint(point), ground = project(point, 0);
    if (!target || !ground) return {altitude: 0, target: null, roadAnchor: 'native'};
    // A bounded least-squares Newton step works with both linear screen-height
    // deltas and perspective projection. Probe BOTH x and y: bearing can rotate
    // altitude displacement away from the screen's vertical direction.
    const reference = floorAltitude(mapView.currentFloor) ?? 0;
    const radius = Math.max(100, Math.abs(reference) * 2);
    // Outdoor's camera is registered to the selected floor plane. Start there;
    // SDK screen coordinates round to 0.1px, so use a ten-meter derivative.
    let altitude = reference, anchor = project(point, reference) ?? ground;
    for (let i = 0; i < 8 && separation(anchor, target) > .12; i++) {
      const probe = project(point, altitude + 10);
      if (!probe) break;
      const dx = probe.x - anchor.x, dy = probe.y - anchor.y;
      const norm = dx * dx + dy * dy;
      if (norm < 1e-12) break; // At pitch 0, already-aligned ground needs no solve.
      const step = 10 * ((target.x - anchor.x) * dx + (target.y - anchor.y) * dy) / norm;
      const next = Math.max(Math.min(0, reference - radius),
        Math.min(Math.max(0, reference + radius), altitude + step));
      if (!Number.isFinite(next) || Math.abs(next - altitude) < 1e-8) break;
      altitude = next; anchor = project(point, altitude);
      if (!anchor) return null;
    }
    if (separation(anchor, target) > 1) return null;
    return {altitude, target, roadAnchor: 'outdoor'};
  }
  function pixelScale(point, altitude, mode, heading) {
    const center = project(point, altitude);
    const longitudeMeters = 111320 * Math.cos(point.latitude * Math.PI / 180);
    if (!center || Math.abs(longitudeMeters) < .01) return 4;
    const [width, height, length] = DIMENSIONS[mode];
    const angle = heading * Math.PI / 180, sin = Math.sin(angle), cos = Math.cos(angle);
    const span = scale => {
      const corners = [];
      for (const x of [-width / 2, width / 2]) for (const z of [-length / 2, length / 2]) {
        const east = (x * cos - z * sin) * scale;
        const north = (-x * sin - z * cos) * scale;
        for (const y of [0, height]) {
          const screen = project({latitude: point.latitude + north / 111320,
            longitude: point.longitude + east / longitudeMeters}, altitude + y * scale);
          if (!screen) return null;
          corners.push(screen);
        }
      }
      return Math.max(Math.max(...corners.map(p => p.x)) - Math.min(...corners.map(p => p.x)),
        Math.max(...corners.map(p => p.y)) - Math.min(...corners.map(p => p.y)));
    };
    const unitPixels = span(1);
    if (!Number.isFinite(unitPixels) || unitPixels < .001) return 4;
    let scale = TARGET_PIXELS / unitPixels;
    // Refine once because tall models change apparent size under perspective.
    const pixels = span(scale);
    if (Number.isFinite(pixels) && pixels > .001) scale *= TARGET_PIXELS / pixels;
    return Number.isFinite(scale) && scale > 0 ? Math.min(1000, Math.max(.001, scale)) : 4;
  }
  function tint() {
    try {const color = getColor(); return typeof color === 'string' && color.trim() ? color : DEFAULT_COLOR;}
    catch {return DEFAULT_COLOR;}
  }
  function unbind() {
    if (!subscribed) return;
    subscribed = false;
    for (const event of EVENTS) mapView.off(event, refresh);
  }
  function bind() {
    if (subscribed || typeof mapView.on !== 'function' || typeof mapView.off !== 'function') return;
    subscribed = true;
    for (const event of EVENTS) mapView.on(event, refresh);
  }
  function removeModel() {
    const previous = model;
    model = null; applied = null; pending = false;
    if (previous) mapView.Models.remove(previous);
  }
  function reset() {
    epoch++; latest = null; unbind(); removeModel();
  }
  function paint(snapshot, isCurrent) {
    const plane = snapshot.kind === 'road' ? roadPlane(snapshot.coordinate) : {
      altitude: snapshot.coordinate.floorId == null ? 0 : floorAltitude(floorFor(snapshot.coordinate.floorId)),
      target: null, roadAnchor: null,
    };
    if (!plane || plane.altitude === null) throw new Error('TRAVELER_GROUND_UNRESOLVED');
    const scale = pixelScale(snapshot.coordinate, plane.altitude, snapshot.mode, snapshot.heading);
    const color = tint();
    const next = {...snapshot, ...plane, scale, color,
      projectedAnchor: project(snapshot.coordinate, plane.altitude)};
    if (!isCurrent()) return false;
    if (model && (applied.mode !== snapshot.mode || applied.url !== snapshot.url ||
        applied.coordinate.floorId !== snapshot.coordinate.floorId)) removeModel();
    const position = mapView.createCoordinate({...snapshot.coordinate, verticalOffset: 0});
    // glTF is Y-up; Mappedin's world is Z-up. In SDK Euler XYZ order this
    // maps up to +Z and model front -Z to the geographic bearing on the map.
    const state = {position, altitude: plane.altitude, rotation: [90, -snapshot.heading, 0],
      scale: [scale, scale, scale], material: {TravelerBody: {color}}, visible: true, interactive: false};
    if (!isCurrent()) return false;
    let added = false;
    if (!model) {
      // Hide during creation: Models.add may inherit a floor before the explicit
      // absolute altitude is applied. No render can display that temporary pose.
      const created = mapView.Models.add(position, snapshot.url, {...state, visible: false,
        visibleThroughGeometry: true});
      if (!isCurrent()) {if (created) mapView.Models.remove(created); return false;}
      if (!created) throw new Error('TRAVELER_MODEL_NOT_CREATED');
      model = created; added = true;
    }
    const same = applied && applied.mode === next.mode && applied.url === next.url &&
      applied.color === next.color && applied.heading === next.heading &&
      applied.coordinate.latitude === next.coordinate.latitude &&
      applied.coordinate.longitude === next.coordinate.longitude &&
      applied.coordinate.floorId === next.coordinate.floorId &&
      Math.abs(applied.altitude - next.altitude) < 1e-6 && Math.abs(applied.scale - next.scale) < 1e-6;
    if (added || pending || !same) mapView.updateState(model, state);
    if (!isCurrent()) return false;
    applied = next; pending = false; error = null; bind();
    return true;
  }
  function refresh() {
    if (disposed || !latest || painting) return;
    const token = epoch;
    painting = true;
    try {paint(latest, () => !disposed && epoch === token);}
    catch (failure) {
      error = failure;
      // Native camera-change can arrive before Outdoor's matching camera pose.
      // Keep the owned model/listeners so post-render can retry that transient
      // mismatch while paused; a stale event must never add a replacement.
      if (latest?.kind === 'road' && failure.message === 'TRAVELER_GROUND_UNRESOLVED') {
        if (model && !pending) mapView.updateState(model, {visible: false});
        pending = true;
      } else reset();
    }
    finally {painting = false;}
  }
  function getState() {
    return Object.freeze({supported, disposed, active: Boolean(model) && !pending, pending, mode: applied?.mode ?? null,
      modelId: model?.id ?? null, coordinate: applied ? Object.freeze({...applied.coordinate}) : null,
      altitude: applied?.altitude ?? null, scale: applied ? Object.freeze([applied.scale, applied.scale, applied.scale]) : null,
      heading: applied?.heading ?? null, color: applied?.color ?? null,
      projectedAnchor: detachedPoint(applied?.projectedAnchor), roadAnchor: applied?.roadAnchor ?? null,
      routeAnchor: detachedPoint(applied?.target),
      projectionErrorPixels: applied?.target && applied.projectedAnchor ?
        separation(applied.target, applied.projectedAnchor) : null,
      error: error ? Object.freeze({name: error.name, message: error.message}) : null});
  }
  const api = {
    update(frame, guard) {
      const valid = () => !disposed && !guard?.signal?.aborted &&
        (typeof guard?.isCurrent !== 'function' || guard.isCurrent());
      if (!supported || !valid()) return false;
      let result = false;
      const effect = () => {
        if (!valid()) return;
        const token = ++epoch;
        const current = () => valid() && epoch === token;
        const input = frame?.coordinate;
        if (!validCoordinate(input)) {reset(); return;}
        const kind = frame.kind === 'gap' ? latest?.kind ?? (input.floorId ? 'indoor' : 'road') : frame.kind;
        const requested = frame.travelMode ?? (frame.kind === 'gap' ? latest?.mode : null);
        const mode = Object.hasOwn(DIMENSIONS, requested) ? requested : kind === 'road' ? 'car' : 'pedestrian';
        const url = modelUrls[mode];
        if (typeof url !== 'string' || !url) {reset(); return;}
        const snapshot = {kind, mode, url,
          coordinate: {latitude: input.latitude, longitude: input.longitude,
            floorId: kind === 'road' ? undefined : input.floorId ?? input.floor?.id},
          heading: Number.isFinite(frame.heading) ? (frame.heading % 360 + 360) % 360 :
            latest?.mode === mode ? latest.heading : 0};
        painting = true;
        try {
          result = paint(snapshot, current);
          // Publish a frame only after its guarded native update succeeds.
          // Otherwise a camera refresh could resurrect an invalidated mode.
          if (result && current()) latest = snapshot;
        }
        catch (failure) {
          if (current()) {
            error = failure;
            if (snapshot.kind === 'road' && failure.message === 'TRAVELER_GROUND_UNRESOLVED') {
              // Native/Outdoor cameras publish at different stages of one render.
              // Retain the accepted frame, hide an old pose, and retry after sync.
              // This is a handled frame: the parent must not add a floating SVG.
              if (model && !pending) mapView.updateState(model, {visible: false});
              if (current()) {pending = true; latest = snapshot; bind(); result = true;}
            } else reset();
          }
        }
        finally {painting = false;}
      };
      if (typeof guard?.commit === 'function') guard.commit(effect);
      else effect();
      return result;
    },
    clear() {reset(); error = null; return getState();},
    dispose() {if (!disposed) {disposed = true; reset();} return getState();},
    getState,
  };
  return Object.freeze(api);
}
