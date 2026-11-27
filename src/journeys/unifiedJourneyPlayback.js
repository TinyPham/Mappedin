import {airTrackLatitudeAt,splitProjectedAirEdge} from '../navigation/airTrackProjection.js';
const MODES = new Set(['all', 'road', 'indoor']);
const KINDS = new Set(['air', 'road', 'indoor', 'connector', 'gap']);
const clamp = value => Math.max(0, Math.min(1, value));
const nonnegative = value => Number.isFinite(value) && value >= 0;
const positive = value => Number.isFinite(value) && value > 0;

function coordinate(value) {
  if (!value || !Number.isFinite(value.latitude) || !Number.isFinite(value.longitude) ||
      Math.abs(value.latitude) > 90 || Math.abs(value.longitude) > 180) return null;
  const floorId = value.floorId ?? value.floorID ?? value.floor?.id;
  if (value.floorId != null && value.floor?.id != null && value.floorId !== value.floor.id) {
    throw new TypeError('Conflicting coordinate floors');
  }
  return Object.freeze({latitude: value.latitude, longitude: value.longitude, floorId,
    ...(Number.isFinite(value.visualAltitudeMeters)&&value.visualAltitudeMeters>=0&&value.visualAltitudeMeters<=400000
      ?{visualAltitudeMeters:value.visualAltitudeMeters,airDisplayFloorId:value.airDisplayFloorId}:{})});
}

function meters(a, b) {
  if (!a || !b) return 0;
  const radians = Math.PI / 180;
  const lat = (b.latitude - a.latitude) * radians;
  const lon = (b.longitude - a.longitude) * radians;
  const h = Math.sin(lat / 2) ** 2 + Math.cos(a.latitude * radians) *
    Math.cos(b.latitude * radians) * Math.sin(lon / 2) ** 2;
  return 6371000 * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
}

const samePoint = (a, b) => a && b && a.latitude === b.latitude &&
  a.longitude === b.longitude && a.floorId === b.floorId;

function interpolate(a, b, fraction, wrapLongitude = false) {
  if (!a || !b) return a ?? b;
  if(fraction===0)return a;
  if(fraction===1)return b;
  let delta=b.longitude-a.longitude;
  if(wrapLongitude&&Math.abs(delta)>180)delta-=Math.sign(delta)*360;
  let longitude=a.longitude+delta*fraction;
  if(wrapLongitude)longitude=((longitude+180)%360+360)%360-180;
  // Air GeoJSON edges are drawn in Mercator. Interpolate the same edge in that
  // projection so the airplane cannot drift away from a long rendered segment.
  // Provider vertices and segment boundaries remain unchanged.
  const latitude=wrapLongitude
    ?airTrackLatitudeAt(a.latitude,b.latitude,fraction)
    :a.latitude+(b.latitude-a.latitude)*fraction;
  return Object.freeze({latitude,
    longitude, floorId: a.floorId,
    ...(Number.isFinite(a.visualAltitudeMeters)&&Number.isFinite(b.visualAltitudeMeters)?{
      visualAltitudeMeters:a.visualAltitudeMeters+(b.visualAltitudeMeters-a.visualAltitudeMeters)*fraction,
      airDisplayFloorId:a.airDisplayFloorId}: {})});
}

function heading(a, b) {
  if (!a || !b || (a.latitude === b.latitude && a.longitude === b.longitude)) return null;
  const radians = Math.PI / 180;
  const lat1 = a.latitude * radians, lat2 = b.latitude * radians;
  const longitude = (b.longitude - a.longitude) * radians;
  const y = Math.sin(longitude) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(longitude);
  return (Math.atan2(y, x) / radians + 360) % 360;
}

/**
 * Pure, snapshotted timeline for an ordered {legs} journey. No SDK/DOM/network work.
 * Each leg has kind, coordinates, optional distanceMeters/durationSeconds and
 * optional segmentDurationsSeconds (one travel duration per coordinate edge).
 * Missing durations use distance / fallbackSpeeds[leg.travelMode || leg.kind]:
 * walking 1.4m/s and car 13.9m/s by default; road defaults to car. Explicit edge
 * timings take precedence over the leg total. Zero durations are valid.
 *
 * totalSeconds/elapsedSeconds always measure travel time. baseSpeed defaults to
 * 1 (real time). An explicitly supplied targetPreviewSeconds opts into
 * max(1, totalSeconds / targetPreviewSeconds). A supplied baseSpeed overrides
 * this. User playback speed multiplies it separately.
 * Frames expose road leg travelMode (default car), or pedestrian for indoor/
 * connector legs. heading is the current edge bearing in degrees clockwise from
 * north; gaps, empty geometry and stationary points have no heading (null).
 *
 * Modes select exactly their named kind; connectors are included only in all.
 * Original legIndex values survive filtering. Omitted legs, null/invalid points,
 * unequal leg endpoints and ANY floor change become gap entries, never lines.
 * Explicit gaps consume zero known travel seconds. An edge changing floors keeps
 * its supplied travel duration but is skipped, not interpolated, on resume.
 * sample(fraction) holds at a gap's source; playback additionally gates crossings.
 */
export function buildJourneyPreviewTimeline(journey, options = {}) {
  const {mode = 'all', targetPreviewSeconds, baseSpeed,
    fallbackSpeeds = {}} = options;
  if (!Array.isArray(journey?.legs)) throw new TypeError('Expected journey.legs');
  if (!MODES.has(mode)) throw new TypeError('Invalid preview mode');
  if ((targetPreviewSeconds !== undefined && !positive(targetPreviewSeconds)) ||
      (baseSpeed != null && !positive(baseSpeed))) {
    throw new RangeError('Preview speed and target duration must be positive');
  }
  const speeds = {walking: 1.4, car: 13.9, ...fallbackSpeeds};
  if (Object.values(speeds).some(value => !positive(value))) throw new RangeError('Invalid fallback speed');
  for (const leg of journey.legs) {
    if (!KINDS.has(leg?.kind)) throw new TypeError('Invalid journey leg kind');
  }
  const entries = [];
  let totalSeconds = 0, totalDistanceMeters = 0, previous = null, previousLeg = -1;
  const append = (type, from, to, duration, kind, legIndex, reason) => {
    let startSeconds = totalSeconds;
    const prior = entries.at(-1);
    if (type === 'gap' && reason === 'MISSING_GEOMETRY' && prior?.gap?.reason === reason &&
        prior.legIndex === legIndex) {
      entries.pop(); from = prior.from; startSeconds = prior.startSeconds;
    }
    const gap = type === 'gap' ? Object.freeze({reason, from, to, legIndex}) : undefined;
    const travelMode = type === 'gap' ? null : kind === 'air' ? 'airplane' : kind === 'road' ?
      journey.legs[legIndex].travelMode || 'car' : 'pedestrian';
    entries.push(Object.freeze({type, from, to, kind, legIndex, gap,
      travelMode, heading: type === 'move' ? heading(from, to) : null,
      startSeconds, endSeconds: totalSeconds + duration}));
    totalSeconds += duration;
  };
  for (const [legIndex, leg] of journey.legs.entries()) {
    if (leg.kind !== 'gap' && mode !== 'all' && leg.kind !== mode && !(mode==='road'&&leg.kind==='air')) continue;
    if (leg.kind === 'gap' && mode !== 'all') continue;
    const points = Array.isArray(leg.coordinates) ? Array.from(leg.coordinates, coordinate) : [];
    if (leg.kind === 'gap') {
      append('gap', points[0] ?? previous, points.at(-1) ?? null, 0, 'gap', legIndex,
        leg.reason ?? 'EXPLICIT_GAP');
      previous = points.at(-1) ?? previous;
      continue;
    }
    if (previousLeg >= 0 && mode !== 'all' && legIndex > previousLeg + 1) {
      const explicit = journey.legs.slice(previousLeg + 1, legIndex).find(item => item.kind === 'gap');
      append('gap', previous, points[0] ?? null, 0, 'gap', legIndex,
        explicit?.reason ?? 'FILTERED_LEGS');
    } else if (entries.length && entries.at(-1).type !== 'gap' && !samePoint(previous, points[0]) &&
        !(journey.legs[previousLeg]?.kind==='air'&&journey.legs[previousLeg]?.visualArc===true&&leg.kind==='indoor'&&
          previous?.visualAltitudeMeters===0&&previous.airDisplayFloorId===points[0]?.floorId&&
          previous.latitude===points[0]?.latitude&&previous.longitude===points[0]?.longitude)) {
      append('gap', previous, points[0] ?? null, 0, 'gap', legIndex,
        previous && points[0] && previous.floorId !== points[0].floorId ? 'FLOOR_CHANGE' : 'DISCONNECTED_LEGS');
    }
    const lengths = points.slice(1).map((point, i) => meters(points[i], point));
    const geometricDistance = lengths.reduce((sum, value) => sum + value, 0);
    const distance = leg.distanceMeters ?? geometricDistance;
    if (!nonnegative(distance)) throw new RangeError('Invalid leg distance');
    totalDistanceMeters += distance;
    const edgeDurations = leg.segmentDurationsSeconds;
    if (edgeDurations != null && (!Array.isArray(edgeDurations) ||
        edgeDurations.length !== Math.max(0, points.length - 1) ||
        Array.from(edgeDurations).some(value => !nonnegative(value)))) {
      throw new RangeError('Invalid segment durations');
    }
    const speed = speeds[leg.travelMode] ?? speeds[leg.kind] ??
      speeds[leg.kind === 'road' ? 'car' : 'walking'];
    const duration = edgeDurations?.length ? edgeDurations.reduce((sum, value) => sum + value, 0) :
      leg.durationSeconds ?? distance / speed;
    if (!nonnegative(duration)) throw new RangeError('Invalid leg duration');
    if (points.length < 2) {
      append(points[0] ? 'move' : 'gap', points[0] ?? previous, points[0] ?? null,
        duration, points[0] ? leg.kind : 'gap', legIndex, 'MISSING_GEOMETRY');
    } else {
      for (let i = 1; i < points.length; i++) {
        const a = points[i - 1], b = points[i];
        const seconds = edgeDurations?.[i - 1] ?? duration *
          (geometricDistance ? lengths[i - 1] / geometricDistance : 1 / lengths.length);
        const reason = !a || !b ? 'MISSING_GEOMETRY' : a.floorId !== b.floorId ? 'FLOOR_CHANGE' : null;
        // Keep the last verified point while geometry is absent. Never filter out
        // nulls then interpolate across the resulting invented connection.
        const from = a ?? points.slice(0, i).findLast(Boolean) ?? previous;
        const to = b ?? points.slice(i + 1).find(Boolean) ?? null;
        append(reason ? 'gap' : 'move', from, to, seconds,
          reason ? 'gap' : leg.kind, legIndex, reason);
      }
    }
    previous = points.at(-1) ?? previous;
    previousLeg = legIndex;
  }
  if (!Number.isFinite(totalSeconds) || !Number.isFinite(totalDistanceMeters)) {
    throw new RangeError('Journey metrics overflow');
  }
  const acceleration = baseSpeed ?? (targetPreviewSeconds === undefined ? 1 :
    Math.max(1, totalSeconds / targetPreviewSeconds));
  const timeline = {mode, entries: Object.freeze(entries), totalSeconds, totalDistanceMeters,
    baseSpeed: acceleration, previewSeconds: totalSeconds / acceleration,
    sample(fraction) {
      if (!Number.isFinite(fraction)) throw new RangeError('Invalid seek fraction');
      return sampleAt(timeline, clamp(fraction) * totalSeconds, new Set(), fraction >= 1);
    }};
  return Object.freeze(timeline);
}

function sampleAt(timeline, seconds, skipped, atEnd = false) {
  const entries = timeline.entries;
  let entry;
  if (atEnd) entry = entries.at(-1);
  else entry = entries.find((item, index) => !skipped.has(index) &&
    (item.type === 'gap' ? seconds >= item.startSeconds && seconds <= item.endSeconds : seconds < item.endSeconds));
  entry ??= entries.at(-1);
  const gap = !atEnd && entry?.type === 'gap' && !skipped.has(entries.indexOf(entry)) ? entry.gap : undefined;
  const fraction = entry && entry.endSeconds > entry.startSeconds ?
    clamp((seconds - entry.startSeconds) / (entry.endSeconds - entry.startSeconds)) : 1;
  const position=!entry?null:gap?entry.from:atEnd?entry.to??entry.from:interpolate(entry.from,entry.to,fraction,entry.kind==='air');
  let routeTangent;
  if(entry?.kind==='air'&&Number.isFinite(entry.from?.visualAltitudeMeters)){
    const parts=splitProjectedAirEdge(entry.from,entry.to);
    const pair=parts.find(pair=>Math.abs(position.longitude-pair[0].longitude)<=180)||parts[0];
    routeTangent={from:pair[0],to:pair[1]};
  }
  return Object.freeze({coordinate:position, kind: gap ? 'gap' : entry?.kind ?? null,
    travelMode: entry?.travelMode ?? null, heading: entry?.heading ?? null,
    ...(routeTangent?{routeTangent}:{}),
    legIndex: entry?.legIndex ?? -1, progress: timeline.totalSeconds ? clamp(seconds / timeline.totalSeconds) : atEnd ? 1 : 0,
    elapsedSeconds: seconds, totalSeconds: timeline.totalSeconds, gap});
}

/**
 * SDK-independent lifecycle. Clock/RAF units are milliseconds. All controls are
 * synchronous and return an immutable state. phase is idle/ready/playing/paused/
 * gap/completed/stopped/error/disposed. play() starts/restarts, resume() alone
 * acknowledges a gap. A UI can automatically skip gaps by calling resume() from
 * onFrame when frame.phase === 'gap'; async handlers must use guard.commit().
 * seek() deliberately repositions without drawing a link;
 * a seek into a gap pauses there and seeking backwards re-arms later gaps.
 *
 * onFrame(frame, {signal, isCurrent, commit}) may be async. Calls (including
 * onGap) serialize; only the newest waiting frame survives. After EACH awaited
 * SDK operation, use isCurrent() or commit(() => paint()) before further side
 * effects. Signal aborts on load/seek/pause/stop/dispose/speed change, allowing
 * the adapter to cancel owned camera animations. Already-started native work
 * cannot be undone here; the adapter must observe the signal/guard. A callback
 * ignoring abort still serializes and must settle before a new callback starts.
 * Current callback errors cancel playback and appear in getState().error;
 * stale rejections are ignored. dispose() emits no further callbacks.
 */
export function createUnifiedJourneyPlayback({
  now = () => performance.now(),
  requestFrame = callback => requestAnimationFrame(callback),
  cancelFrame = id => cancelAnimationFrame(id),
  onFrame = () => {}, onGap, ...timelineOptions
} = {}) {
  let timeline = null, elapsed = 0, phase = 'idle', speed = 1, lastTime = 0;
  let raf = null, epoch = 0, pending = null, running = false, active = null;
  let skipped = new Set(), currentGap = -1, notifiedGap = null, error;
  const alive = () => phase !== 'disposed';
  const getState = () => Object.freeze({
    ...(timeline ? sampleAt(timeline, elapsed, skipped, phase === 'completed') :
      {coordinate: null, kind: null, travelMode: null, heading: null, legIndex: -1,
        progress: 0, elapsedSeconds: 0, totalSeconds: 0, gap: undefined}),
    phase, speed, baseSpeed: timeline?.baseSpeed ?? 1, mode: timeline?.mode ?? 'all',
    ...(error ? {error} : {}),
  });
  const invalidate = () => {
    epoch++;
    if (raf !== null) cancelFrame(raf);
    raf = null; pending = null;
    active?.abort();
  };
  async function drain() {
    if (running) return;
    running = true;
    try {
      while (pending && alive()) {
        const item = pending; pending = null;
        if (item.epoch !== epoch) continue;
        const controller = new AbortController(); active = controller;
        const isCurrent = () => alive() && epoch === item.epoch && !controller.signal.aborted;
        const guard = Object.freeze({signal: controller.signal, isCurrent,
          commit(effect) {if (!isCurrent()) return false; effect(); return true;}});
        try {
          if (item.notifyGap && item.state.gap !== notifiedGap) {
            notifiedGap = item.state.gap;
            if (onGap) await onGap(item.state, guard);
          }
          if (isCurrent()) await onFrame(item.state, guard);
        } catch (failure) {
          if (isCurrent()) {
            invalidate(); phase = 'error'; error = failure;
          }
        } finally {
          controller.abort();
          if (active === controller) active = null;
        }
      }
    } finally {running = false;}
  }
  const publish = (notifyGap = false) => {
    if (!alive()) return;
    const state = getState();
    // A control can invalidate the queue before a pending gap is delivered.
    // Delivery belongs to the active gap, rather than to that discarded frame.
    notifyGap ||= Boolean(state.phase === 'gap' && state.gap && state.gap !== notifiedGap);
    pending = {state, epoch, notifyGap};
    void drain();
  };
  function locateGap() {
    return timeline.entries.findIndex((entry, index) => entry.type === 'gap' && !skipped.has(index) &&
      elapsed >= entry.startSeconds && elapsed <= entry.endSeconds);
  }
  function advance() {
    if (phase !== 'playing') return false;
    const time = now();
    const target = Math.min(timeline.totalSeconds, elapsed + Math.max(0, time - lastTime) / 1000 * speed * timeline.baseSpeed);
    lastTime = time;
    const index = timeline.entries.findIndex((entry, i) => entry.type === 'gap' &&
      !skipped.has(i) && entry.startSeconds >= elapsed && entry.startSeconds <= target);
    if (index >= 0) {
      elapsed = timeline.entries[index].startSeconds; currentGap = index; phase = 'gap';
      return true;
    }
    elapsed = target;
    if (elapsed >= timeline.totalSeconds) phase = 'completed';
    return false;
  }
  function schedule() {
    if (phase !== 'playing' || raf !== null) return;
    const token = epoch;
    raf = requestFrame(() => {
      if (token !== epoch || phase !== 'playing') return;
      raf = null;
      const gap = advance();
      publish(gap); schedule();
    });
  }
  function start() {
    phase = 'playing'; lastTime = now();
    const gap = advance(); publish(gap); schedule();
    return getState();
  }
  const api = {
    load(journey, options = {}) {
      if (!alive()) throw new Error('Playback is disposed');
      // Build first: invalid input cannot interrupt a currently usable route.
      const next = buildJourneyPreviewTimeline(journey, {...timelineOptions, ...options});
      invalidate(); timeline = next; elapsed = 0; skipped = new Set(); currentGap = -1;
      notifiedGap = null;
      error = undefined; phase = 'ready'; publish(); return getState();
    },
    play() {
      if (!alive() || !timeline || phase === 'playing' || phase === 'gap') return getState();
      if (phase === 'paused') return api.resume();
      invalidate(); error = undefined;
      if (phase === 'completed' || phase === 'error') {elapsed = 0; skipped.clear(); currentGap = -1;}
      return start();
    },
    pause() {
      if (!alive() || !timeline || phase === 'gap' || phase === 'paused') return getState();
      const gap = advance(); invalidate();
      if (!gap && phase !== 'completed') phase = 'paused';
      publish(gap); return getState();
    },
    resume() {
      if (!alive() || !timeline) return getState();
      if (phase !== 'gap' && phase !== 'paused') return api.play();
      invalidate();
      if (currentGap >= 0) {
        skipped.add(currentGap); elapsed = timeline.entries[currentGap].endSeconds; currentGap = -1;
      }
      return start();
    },
    seek(fraction) {
      if (!alive()) return getState();
      if (!Number.isFinite(fraction)) throw new RangeError('Invalid seek fraction');
      if (!timeline) return getState();
      const playing = phase === 'playing';
      invalidate(); elapsed = clamp(fraction) * timeline.totalSeconds;
      notifiedGap = null;
      skipped = new Set(timeline.entries.flatMap((entry, i) =>
        entry.type === 'gap' && entry.endSeconds < elapsed ? [i] : []));
      currentGap = fraction >= 1 ? -1 : locateGap(); error = undefined;
      phase = fraction >= 1 ? 'completed' : currentGap >= 0 ? 'gap' : playing ? 'playing' : 'paused';
      lastTime = now(); publish(currentGap >= 0); schedule(); return getState();
    },
    stop() {
      if (!alive()) return getState();
      invalidate(); elapsed = 0; skipped.clear(); currentGap = -1; error = undefined;
      phase = 'stopped'; publish(); return getState();
    },
    setSpeed(value) {
      if (!alive()) return getState();
      if (![.5, 1, 2, 3, 4, 8, 10].includes(value)) throw new RangeError('Speed must be 0.5, 1, 2, 3, 4, 8 or 10');
      const gap = advance(); invalidate(); speed = value;
      publish(gap); schedule(); return getState();
    },
    dispose() {
      if (alive()) {invalidate(); phase = 'disposed';}
      return getState();
    },
    getState,
  };
  return Object.freeze(api);
}
