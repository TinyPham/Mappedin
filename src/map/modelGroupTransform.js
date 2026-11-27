import { Euler, Matrix4, Vector3 } from 'three';

/**
 * Pure floor-plane group math. Coordinates are WGS84 degrees; distances, GLB
 * bounds and elevation are meters. Local x=east, y=north, z=up. This fixed-origin
 * equirectangular approximation is for indoor extents, not geodesic surveying.
 *
 * Inputs are flat model payloads (latitude, longitude, rotation:[x,y,z] degrees,
 * scale:[x,y,z], elevation). Other acyclic JSON payload fields are retained.
 * Outputs are independent deeply frozen snapshots, including the returned array.
 * Always evaluate edits against the initial session snapshot to avoid drift.
 */
const RADIUS = 6378137;
const RAD = Math.PI / 180;

function finite(value, name) {
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be finite`);
  return value;
}

function coordinate(value, name = 'coordinate') {
  finite(value?.latitude, `${name}.latitude`);
  finite(value?.longitude, `${name}.longitude`);
  if (Math.abs(value.latitude) >= 90) throw new RangeError(`${name}.latitude must be between the poles`);
  if (Math.abs(value.longitude) > 180) throw new RangeError(`${name}.longitude must be in [-180,180]`);
  return value;
}

function wrapLongitude(value) {
  if (value >= -180 && value <= 180) return value;
  return ((value + 180) % 360 + 360) % 360 - 180;
}

function vector(value, fallback, name) {
  if (value === undefined && fallback) return [...fallback];
  const result = Array.isArray(value) ? [...value] : [value?.x, value?.y, value?.z];
  if (result.length !== 3 || !result.every(Number.isFinite)) throw new TypeError(`${name} must contain three finite numbers`);
  return result;
}

function freeze(value, ancestors = new WeakSet()) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    const prototype = Object.getPrototypeOf(value);
    if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null)
      throw new TypeError('Model payloads must contain only JSON objects and arrays');
    if (ancestors.has(value)) throw new TypeError('Model JSON payloads must be acyclic');
    ancestors.add(value);
    for (const child of Object.values(value)) freeze(child, ancestors);
    ancestors.delete(value);
    Object.freeze(value);
  }
  return value;
}

/** Convert a coordinate to fixed-origin east/north meters, including cos(latitude). */
export function toLocalMeters(point, origin) {
  coordinate(point); coordinate(origin, 'origin');
  return {
    x: wrapLongitude(point.longitude - origin.longitude) * RAD * RADIUS * Math.cos(origin.latitude * RAD),
    y: (point.latitude - origin.latitude) * RAD * RADIUS,
  };
}

/** Inverse of toLocalMeters; use the destination latitude when moving a group. */
export function fromLocalMeters(point, origin) {
  coordinate(origin, 'origin');
  finite(point?.x, 'x'); finite(point?.y, 'y');
  const result = {
    latitude: origin.latitude + point.y / RADIUS / RAD,
    longitude: wrapLongitude(origin.longitude + point.x / (RADIUS * RAD * Math.cos(origin.latitude * RAD))),
  };
  return coordinate(result);
}

/** Metric position-bounds center (not GLB geometry center), or null for no models. */
export function groupAnchor(models) {
  if (!models.length) return null;
  const reference = coordinate(models[0]);
  let minLatitude = Infinity, maxLatitude = -Infinity, minLongitude = Infinity, maxLongitude = -Infinity;
  for (const model of models) {
    coordinate(model);
    const longitude = reference.longitude + wrapLongitude(model.longitude - reference.longitude);
    minLatitude = Math.min(minLatitude, model.latitude); maxLatitude = Math.max(maxLatitude, model.latitude);
    minLongitude = Math.min(minLongitude, longitude); maxLongitude = Math.max(maxLongitude, longitude);
  }
  // In a fixed metric frame the degree bounds midpoint is also the metric midpoint.
  return { latitude: (minLatitude + maxLatitude) / 2, longitude: wrapLongitude((minLongitude + maxLongitude) / 2) };
}

function rotationMatrix(rotation) {
  // Three's intrinsic ZYX is SDK's extrinsic x, then y, then z: Rz * Ry * Rx.
  return new Matrix4().makeRotationFromEuler(new Euler(...rotation.map(value => value * RAD), 'ZYX'));
}

function worldRotation(rotation, groupMatrix, identity) {
  if (identity) return [...rotation];
  const composed = groupMatrix.clone().multiply(rotationMatrix(rotation));
  // Remove the original local tilt on the RIGHT. What remains is world Rz.
  // This retains the exact source pitch/yaw representation even at gimbal lock,
  // where generic Euler decomposition could otherwise discard the source tilt.
  composed.multiply(rotationMatrix([rotation[0], rotation[1], 0]).invert());
  return [rotation[0], rotation[1], Math.atan2(composed.elements[1], composed.elements[0]) / RAD];
}

/**
 * Rotate/scale source offsets around pivot (default groupAnchor), then map pivot
 * to anchor. A positive angle turns east toward north. Uniform scaleFactor
 * multiplies horizontal spacing and all local scale axes. Elevation stays on its
 * source floor-relative value, including under scaling; no vertical group move.
 * Orientation is left-composed world Rz * Rsource, never a local-axis rotation.
 */
export function transformModelGroup(models, { anchor, pivot = groupAnchor(models), angleDegrees = 0, scaleFactor = 1 }) {
  coordinate(anchor, 'anchor');
  finite(angleDegrees, 'angleDegrees'); finite(scaleFactor, 'scaleFactor');
  if (scaleFactor <= 0) throw new RangeError('scaleFactor must be positive');
  if (!models.length) return Object.freeze([]);
  coordinate(pivot, 'pivot');
  const angle = (angleDegrees % 360) * RAD;
  const sin = Math.sin(angle), cos = Math.cos(angle);
  const groupMatrix = new Matrix4().makeRotationZ(angle);
  return freeze(models.map(model => {
    const local = toLocalMeters(model, pivot);
    const position = fromLocalMeters({
      x: scaleFactor * (cos * local.x - sin * local.y),
      y: scaleFactor * (sin * local.x + cos * local.y),
    }, anchor);
    const rotation = vector(model.rotation, [0, 0, 0], 'rotation');
    const scale = vector(model.scale, [1, 1, 1], 'scale');
    const elevation = finite(model.elevation ?? 0, 'elevation');
    return {
      ...structuredClone(model), ...position,
      rotation: worldRotation(rotation, groupMatrix, angle === 0),
      scale: scale.map(value => value * scaleFactor), elevation,
    };
  }));
}

function convexHull(points) {
  const sorted = points.map(({ x, y }) => ({ x, y })).sort((a, b) => a.x - b.x || a.y - b.y)
    .filter((point, index, all) => !index || point.x !== all[index - 1].x || point.y !== all[index - 1].y);
  if (sorted.length <= 1) return sorted;
  const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const half = values => {
    const output = [];
    for (const point of values) {
      while (output.length > 1 && cross(output.at(-2), output.at(-1), point) <= 0) output.pop();
      output.push(point);
    }
    return output;
  };
  const lower = half(sorted), upper = half([...sorted].reverse());
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

function footprintInFrame(models, boundsByUrl, anchor) {
  const corners = [];
  const min = { x: Infinity, y: Infinity, z: Infinity }, max = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const model of models) {
    const bounds = boundsByUrl instanceof Map ? boundsByUrl.get(model.url) : boundsByUrl?.[model.url];
    if (!bounds) throw new Error(`Missing GLB bounds for ${model.url}`);
    const low = vector(bounds.min, null, 'bounds.min'), high = vector(bounds.max, null, 'bounds.max');
    if (low.some((value, axis) => value > high[axis])) throw new RangeError('GLB bounds.min must not exceed bounds.max');
    const position = toLocalMeters(model, anchor);
    const rotation = rotationMatrix(vector(model.rotation, [0, 0, 0], 'rotation'));
    const scale = vector(model.scale, [1, 1, 1], 'scale');
    const elevation = finite(model.elevation ?? 0, 'elevation');
    for (const x of [low[0], high[0]]) for (const y of [low[1], high[1]]) for (const z of [low[2], high[2]]) {
      const local = new Vector3(x * scale[0], y * scale[1], z * scale[2]).applyMatrix4(rotation);
      const point = { x: position.x + local.x, y: position.y + local.y, z: elevation + local.z };
      corners.push(point);
      for (const axis of ['x', 'y', 'z']) { min[axis] = Math.min(min[axis], point[axis]); max[axis] = Math.max(max[axis], point[axis]); }
    }
  }
  const hull = convexHull(corners);
  const area = Math.abs(hull.reduce((sum, point, index) => {
    const next = hull[(index + 1) % hull.length];
    return sum + (point.x - min.x) * (next.y - min.y) - (next.x - min.x) * (point.y - min.y);
  }, 0)) / 2;
  return freeze({ anchor: { latitude: anchor.latitude, longitude: anchor.longitude }, min, max,
    width: max.x - min.x, length: max.y - min.y, height: max.z - min.z, corners, hull, area });
}

/**
 * Project all eight supplied model-local GLB box corners after S then Rx,Ry,Rz
 * and elevation. Bounds must already include internal GLB node transforms and
 * preserve the asset origin/pivot; never recenter them. Map or object keyed by
 * exact model.url; min/max accept [x,y,z] or {x,y,z}. Missing bounds throw.
 *
 * Returns null for empty input, otherwise {anchor,min,max,width,length,height,
 * corners,hull,area}. All XYZ/corners/hull are meters relative to anchor
 * (groupAnchor); hull is counterclockwise XY, without a closing duplicate.
 * Area is the convex envelope in square meters, NOT occupied/union mesh area.
 * This is a transformed-box footprint, not a mesh collision or polygon-fit test.
 */
export function groupFootprint(models, boundsByUrl) {
  const anchor = groupAnchor(models);
  return anchor ? footprintInFrame(models, boundsByUrl, anchor) : null;
}

/**
 * Fit a projected group envelope to a centered east/north width x length in
 * meters, using the caller's explicit angle. Centers the GEOMETRY envelope at
 * anchor (default groupAnchor), including assets with offset pivots. Missing
 * dimensions are unconstrained. Keeps real size unless allowScale:true; then a
 * single uniform factor fits the limiting dimension (may enlarge). Never
 * stretches axes independently. Does not infer direction or prove polygon fit.
 * Returns {models,scaleFactor,footprint,fits,overflow:{width,length}}; footprint
 * coordinates use the TARGET anchor, unlike groupFootprint's position center.
 */
export function fitModelGroup(models, boundsByUrl, { anchor = groupAnchor(models), pivot = groupAnchor(models),
  angleDegrees = 0, width, length, allowScale = false } = {}) {
  for (const [name, value] of [['width', width], ['length', length]]) {
    if (value !== undefined && (finite(value, name) <= 0)) throw new RangeError(`${name} must be positive`);
  }
  if (!models.length) throw new RangeError('Cannot fit an empty model group');
  const initial = transformModelGroup(models, { anchor, pivot, angleDegrees });
  const measured = footprintInFrame(initial, boundsByUrl, anchor);
  const ratios = [];
  if (width !== undefined && measured.width > 0) ratios.push(width / measured.width);
  if (length !== undefined && measured.length > 0) ratios.push(length / measured.length);
  const scaleFactor = allowScale === true && ratios.length ? Math.min(...ratios) : 1;
  const scaled = scaleFactor === 1 ? initial : transformModelGroup(models, { anchor, pivot, angleDegrees, scaleFactor });
  const uncentered = footprintInFrame(scaled, boundsByUrl, anchor);
  const center = { x: (uncentered.min.x + uncentered.max.x) / 2, y: (uncentered.min.y + uncentered.max.y) / 2 };
  const result = freeze(scaled.map(model => {
    const local = toLocalMeters(model, anchor);
    return { ...structuredClone(model), ...fromLocalMeters({ x: local.x - center.x, y: local.y - center.y }, anchor) };
  }));
  const footprint = footprintInFrame(result, boundsByUrl, anchor);
  // Ignore only sub-micrometer floating-point noise at an exact limiting fit.
  const overflow = { width: Math.max(0, footprint.width - (width ?? Infinity)), length: Math.max(0, footprint.length - (length ?? Infinity)) };
  return freeze({ models: result, scaleFactor, footprint, fits: overflow.width < 1e-6 && overflow.length < 1e-6, overflow });
}
