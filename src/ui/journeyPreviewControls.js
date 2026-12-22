import {createUnifiedJourneyPlayback} from '../journeys/unifiedJourneyPlayback.js';
import {journeyTravelerMarker,JOURNEY_TRAVELER_COLOR} from './journeyTravelerMarker.js';
import {createJourneyTravelerOverlay} from './journeyTravelerOverlay.js';

/**
 * @typedef {import('../navigation/fullJourneyRouting.js').JourneyPoint} JourneyPoint
 * @typedef {import('../navigation/fullJourneyRouting.js').JourneyDisplayMode} JourneyDisplayMode
 * @typedef {import('../navigation/fullJourneyRouting.js').JourneyLegKind} JourneyLegKind
 * @typedef {ReturnType<ReturnType<typeof createUnifiedJourneyPlayback>['getState']>} PlaybackState
 * @typedef {{signal: AbortSignal, isCurrent: () => boolean, commit: (effect: () => void) => boolean,
 *   discontinuity: boolean, phase: string, kind: JourneyLegKind|null}} PreviewGuard
 * @typedef {{kind: JourneyLegKind, coordinates?: readonly (JourneyPoint|null|undefined)[],
 *   reason?: string, visualArc?: boolean, distanceMeters?: number|null, durationSeconds?: number|null,
 *   segmentDurationsSeconds?: readonly number[]|null,
 *   travelMode?: import('../navigation/fullJourneyRouting.js').JourneyTravelMode|'airplane'|null}} PreviewLeg
 * @typedef {{
 *   update: (frame: import('./journeyTravelerOverlay.js').TravelerFrame, guard: PreviewGuard) => boolean|PromiseLike<boolean>,
 *   clear: () => void, dispose?: () => void,
 *   getState?: () => {renderer?: string, supported?: boolean, pending?: boolean, active?: boolean}|null|undefined
 * }} PreviewTraveler
 */

const controlIcon=path=>`<svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="${path}"/></svg>`;
const formatTime = seconds => {
  const value = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(value / 3600);
  const minutes = Math.floor((value % 3600) / 60);
  const remainingSeconds = value % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(remainingSeconds).padStart(2, '0')}`;
};
const available = journey => Array.isArray(journey?.legs) && journey.legs.length > 0;

/**
 * Installs a standalone Vietnamese sidebar toolbar on host. Parent calls refresh()
 * after route/mode changes, start() to open and play, stop() to close. A journey
 * must use the ordered {legs} playback contract. Replace its identity when edited.
 *
 * focusCoordinate(coordinate, guard) owns floor/camera work on the SAME MapView.
 * guard provides signal/isCurrent()/commit(fn). Check after every await, and use
 * signal to cancel owned animations. Seek, gap skips and floor changes are jumps:
 * do not animate a camera/line between their endpoints. guard.discontinuity flags
 * those jumps; guard.phase identifies the frame. No paths are created here.
 * onStart(state) fires once per opened session; onStop(state) once when stopped,
 * replaced, mode-changed, removed or disposed. Pause/resume do not fire hooks.
 *
 * refresh/start return false without a journey (or after dispose), otherwise the
 * current state. stop/dispose/getState return playback state. element is the
 * owned toolbar. Visibility is mirrored to host.hidden as well as element.hidden.
 * stop hides it; refresh makes a usable journey visible again. The root alone
 * owns the journey-preview-controls class; host needs only its parent-owned id.
 * playbackOptions optionally injects clock/RAF and timeline speed configuration;
 * onFrame/onGap are owned by this adapter. dispose removes only its DOM/marker.
 * @param {{
 *   mapView?: Pick<import('@mappedin/mappedin-js').MapView,
 *     'Camera'|'Markers'|'createCoordinate'|'container'|'on'|'off'|'getScreenCoordinateFromCoordinate'>,
 *   host?: HTMLElement|null, getJourney?: () => {legs: readonly PreviewLeg[]}|null|undefined,
 *   getMode?: () => JourneyDisplayMode|null|undefined,
 *   focusCoordinate?: (coordinate: JourneyPoint, guard: PreviewGuard) => void|PromiseLike<void>,
 *   onStart?: (state: PlaybackState) => void, onStop?: (state: PlaybackState) => void, autoSkipGaps?: boolean,
 *   playbackOptions?: {now?: () => number, requestFrame?: typeof requestAnimationFrame,
 *     cancelFrame?: typeof cancelAnimationFrame, targetPreviewSeconds?: number, baseSpeed?: number,
 *     fallbackSpeeds?: Readonly<Record<string, number>>},
 *   travelerVisual?: PreviewTraveler|null, getTravelerColor?: () => string,
 *   getFloorLabel?: (id: string|undefined) => string|undefined
 * }} [options]
 */
export function installJourneyPreviewControls({mapView, host, getJourney, getMode = (() => 'all'),
  focusCoordinate, onStart = () => {}, onStop = () => {}, autoSkipGaps=true, playbackOptions = {},
  travelerVisual=null,getTravelerColor=()=>JOURNEY_TRAVELER_COLOR,getFloorLabel=id=>id} = {}) {
  if (!host?.ownerDocument || typeof getJourney !== 'function' ||
      !mapView?.createCoordinate || !mapView?.Markers?.add || !mapView?.Markers?.remove ||
      !mapView?.Markers?.setPosition) throw new TypeError('Thiếu bản đồ hoặc vùng điều khiển xem trước');
  const document = host.ownerDocument;
  const bindings = [];
  const make = (tag, className, text) => {
    const element = document.createElement(tag);
    element.className = className;
    if (text) element.textContent = text;
    return element;
  };
  const root = make('section', 'journey-preview-controls');
  const setVisible = visible => {root.hidden = !visible; host.hidden = !visible;};
  setVisible(false); root.setAttribute('aria-label', 'Xem trước hành trình');
  const actions = make('div', 'journey-preview-actions');
  const button = (name, text) => {
    const element = make('button', `journey-preview-${name}`, text);
    element.type = 'button'; return element;
  };
  const play = button('play', '');
  const playIcon=make('span','journey-preview-play-icon');play.append(playIcon);
  const skip = button('skip', 'Bỏ qua đoạn chưa nối'); skip.hidden = true;
  const close = button('close', '');close.setAttribute('aria-label','Dừng xem trước');close.setAttribute('title','Dừng xem trước');
  const closeIcon=make('span','journey-preview-close-icon');closeIcon.innerHTML=controlIcon('M6 6h12v12H6z');close.append(closeIcon);
  const seek = make('input', 'journey-preview-seek');
  seek.type = 'range'; seek.min = '0'; seek.max = '1000'; seek.step = '1'; seek.value = '0';
  seek.setAttribute('aria-label', 'Tiến độ xem trước');
  const speedLabel = make('label', 'journey-preview-speed-label', 'Tốc độ:');
  const speed = make('select', 'journey-preview-speed');
  speed.setAttribute('aria-label', 'Tốc độ xem trước');
  for (const value of [.5, 1, 2, 3, 4, 8, 10]) {
    const option = make('option', 'journey-preview-speed-option', `${String(value).replace('.', ',')}x`);
    option.value = String(value); speed.append(option);
  }
  speed.value = '1'; speedLabel.append(speed);
  const progress = make('output', 'journey-preview-progress');
  const status = make('p', 'journey-preview-status');
  status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
  actions.append(play, close, speedLabel); root.append(actions, progress, seek, skip, status); host.append(root);

  let disposed = false, session = false, journey = null, mode = null, marker = null;
  let lastCoordinate = null, markerMode=null, jump = true, focusPaused = false, wantsPlaying=false;
  let renderedPlayIcon=null;
  const travelerOverlay=createJourneyTravelerOverlay({mapView,getColor:getTravelerColor,
    getNativeState:()=>travelerVisual?.getState?.()});
  const removeMarker = () => {
    if (marker) mapView.Markers.remove(marker);
    marker = null; markerMode=null; lastCoordinate = null;
  };
  const hasSelectedLegs = () => journey?.legs.some(leg => leg.kind !== 'gap' &&
    (mode === 'all' || leg.kind === mode || (mode === 'road' && leg.kind === 'air')));
  const render = frame => {
    if (disposed) return;
    if(['completed','error'].includes(frame.phase))wantsPlaying=false;
    const changingFloor=frame.phase==='gap'&&frame.gap?.reason==='FLOOR_CHANGE';
    const arrivingByAir=frame.phase==='gap'&&frame.gap?.reason==='AIR_ARRIVAL_ACCESS';
    const missingAirRoute=frame.phase==='gap'&&frame.gap?.reason==='AIR_ROUTE_DATA_UNAVAILABLE';
    const fromFloor=changingFloor?getFloorLabel(frame.gap.from?.floorId):'';
    const toFloor=changingFloor?getFloorLabel(frame.gap.to?.floorId):'';
    root.setAttribute('data-phase', frame.phase);
    const playLabel = frame.phase === 'playing' ? 'Tạm dừng' : frame.phase === 'paused' ? 'Tiếp tục' :
      frame.phase === 'completed' ? 'Phát lại' : 'Phát xem trước';
    play.setAttribute('aria-label',playLabel);play.setAttribute('title',playLabel);
    const iconState=frame.phase==='playing'?'pause':'play';
    // Preserve the pressed SVG between pointerdown and pointerup. Replacing it
    // on each progress frame prevents the browser from dispatching its click.
    if(renderedPlayIcon!==iconState){
      playIcon.innerHTML=controlIcon(iconState==='pause'?'M6 19h4V5H6v14zm8-14v14h4V5h-4z':'M5 3l14 9-14 9V3z');
      renderedPlayIcon=iconState;
    }
    const handoff = frame.phase === 'gap' && frame.gap?.reason === 'UNCONNECTED_HANDOFF';
    play.disabled = handoff || !hasSelectedLegs() || (frame.phase === 'gap' && (!autoSkipGaps || changingFloor || arrivingByAir || missingAirRoute));
    play.setAttribute('aria-pressed', String(frame.phase === 'playing'));
    skip.hidden = frame.phase !== 'gap' || (autoSkipGaps && !handoff && !changingFloor && !arrivingByAir && !missingAirRoute);
    skip.textContent = missingAirRoute ? 'Tiếp tục tại đoạn có dữ liệu' : arrivingByAir ? 'Tiếp tục tại gate / nhà ga đến' : changingFloor ? `Tiếp tục sang ${toFloor||'tầng tiếp theo'}` : 'Bỏ qua đoạn chưa nối';
    seek.disabled = !hasSelectedLegs() || frame.totalSeconds === 0;
    seek.value = String(Math.round(frame.progress * 1000));
    seek.setAttribute('aria-valuetext', `${Math.round(frame.progress * 100)} phần trăm`);
    progress.textContent = `${formatTime(frame.elapsedSeconds)} / ${formatTime(frame.totalSeconds)}`;
    progress.setAttribute('aria-label', 'Thời gian di chuyển trong hành trình');
    speed.value = String(frame.speed);
    const messages = {
      idle: 'Chọn hành trình để xem trước.', ready: 'Sẵn sàng xem trước hành trình.',
      stopped: 'Đã đóng xem trước.', playing: 'Đang xem trước hành trình.', paused: 'Đã tạm dừng.',
      gap: missingAirRoute ? 'Chưa có dữ liệu đường bay cho đoạn này. Chỉ xem trước các đoạn đã có nguồn; bấm tiếp tục để chuyển tới đoạn tiếp theo.' : arrivingByAir ? 'Đoạn tiếp cận gate / nhà ga chưa được xác minh; bấm tiếp tục để xem phần tiếp theo.' : changingFloor ? `Đổi tầng từ ${fromFloor||'tầng hiện tại'} sang ${toFloor||'tầng tiếp theo'} tại điểm kết nối. Bấm tiếp tục để chuyển tầng.` :
        'Đoạn đường chưa nối: đã tạm dừng. Bấm bỏ qua để đến đoạn tiếp theo.',
      completed: 'Đã xem hết hành trình.', error: 'Không thể xem trước hành trình. Vui lòng thử lại.',
    };
    status.textContent = !hasSelectedLegs() && journey ? 'Không có đoạn đường trong chế độ đã chọn.' : messages[frame.phase] ?? '';
    status.className=`journey-preview-status${frame.phase==='error'?' is-error':handoff||changingFloor||arrivingByAir||missingAirRoute?' is-transition':' is-accessible-only'}`;
  };
  const playback = createUnifiedJourneyPlayback({...playbackOptions,
    async onFrame(frame, guard) {
      if (disposed) return;
      if(autoSkipGaps && wantsPlaying && frame.phase==='gap' && !['UNCONNECTED_HANDOFF','FLOOR_CHANGE','AIR_ARRIVAL_ACCESS','AIR_ROUTE_DATA_UNAVAILABLE'].includes(frame.gap?.reason)){
        jump=true;playback.resume();return;
      }
      render(frame);
      if (!session || ['ready', 'stopped', 'idle'].includes(frame.phase)) return;
      if (!frame.coordinate) return;
      const discontinuity = jump || frame.phase === 'gap' ||
        (lastCoordinate && lastCoordinate.floorId !== frame.coordinate.floorId);
      const context = Object.freeze({...guard, discontinuity: Boolean(discontinuity), phase: frame.phase, kind: frame.kind});
      try {
        // A paused frame can update the marker, but must never begin camera work.
        if ((frame.phase !== 'paused' || focusPaused) && focusCoordinate) await focusCoordinate(frame.coordinate, context);
        const handled=travelerVisual&&guard.isCurrent()?await travelerVisual.update(frame,context):false;
        guard.commit(() => {
          if (disposed || !session) return;
          const visualState=travelerVisual?.getState?.();
          // The approved overlay retries transient projection failures through
          // map events, including while paused. Keep its ownership exclusive so
          // an SDK fallback cannot remain behind after that recovery.
          const approvedOwner=visualState?.renderer==='approved-2.5d'&&visualState.supported;
          if((handled&&!visualState?.pending)||approvedOwner){
            travelerOverlay.clear();removeMarker();lastCoordinate=frame.coordinate;jump=false;focusPaused=false;return;
          }
          const screenVisual=travelerOverlay.update(frame);
          if(handled||screenVisual){removeMarker();lastCoordinate=frame.coordinate;jump=false;focusPaused=false;return;}
          const mode=frame.travelMode||(frame.kind==='road'?(journey.legs[frame.legIndex]?.travelMode||'car'):'pedestrian');
          const position = mapView.createCoordinate({...frame.coordinate,verticalOffset:0});
          if(marker&&markerMode!==mode)removeMarker();
          if (marker) mapView.Markers.setPosition(marker, position);
          else {marker = mapView.Markers.add(position, journeyTravelerMarker(mode,{color:getTravelerColor()}),
            {interactive: false, rank: 'always-visible', placement: 'center', dynamicResize: true, occlude: false,animated:false});markerMode=mode;}
          if(Number.isFinite(frame.heading))marker?.contentEl?.style?.setProperty('--journey-heading',`${frame.heading-(mapView.Camera?.bearing||0)}deg`);
          lastCoordinate = frame.coordinate; jump = false; focusPaused = false;
        });
      } catch (error) {
        if (guard.isCurrent()) render({...frame, phase: 'error'});
        throw error;
      }
    },
    onGap: undefined,
  });
  const listen = (element, event, listener) => {
    element.addEventListener(event, listener);
    bindings.push(() => element.removeEventListener(event, listener));
  };
  const finishSession = () => {
    const wasOpen = session;
    session = false; wantsPlaying=false; playback.stop(); removeMarker();travelerVisual?.clear();travelerOverlay.clear(); jump = true; focusPaused = false;
    if (wasOpen) onStop(playback.getState());
  };
  const api = {
    element: root,
    refresh() {
      if (disposed) return false;
      const next = getJourney(), nextMode = getMode() ?? 'all';
      if (!available(next)) {
        finishSession(); journey = null; mode = null; setVisible(false);
        return false;
      }
      if (next !== journey || nextMode !== mode) {
        finishSession();
        // Set metadata first: load publishes its initial frame synchronously.
        journey = next; mode = nextMode;
        playback.load(journey, {mode});
      }
      setVisible(true); render(playback.getState()); return playback.getState();
    },
    start() {
      if (!api.refresh() || !hasSelectedLegs()) return false;
      if (!session) {session = true; jump = true; onStart(playback.getState());}
      if (['completed', 'error', 'stopped'].includes(playback.getState().phase)) jump = true;
      wantsPlaying=true;const state = playback.getState().phase==='gap'?playback.resume():playback.play(); render(state); return state;
    },
    stop() {
      if (disposed) return playback.getState();
      finishSession(); setVisible(false); render(playback.getState()); return playback.getState();
    },
    dispose() {
      if (disposed) return playback.getState();
      finishSession(); playback.dispose(); disposed = true; setVisible(false);
      travelerVisual?.dispose?.();
      travelerOverlay.dispose();
      for (const unbind of bindings) unbind();
      root.remove(); return playback.getState();
    },
    getState: () => playback.getState(),
  };
  listen(play, 'click', () => {
    const frame=playback.getState();
    if (wantsPlaying && !['completed','error'].includes(frame.phase)) {
      wantsPlaying=false;focusPaused = false;
      render(frame.phase==='gap'?playback.seek(frame.progress):playback.pause());
    }
    else api.start();
  });
  listen(skip, 'click', () => {
    if (disposed || playback.getState().phase !== 'gap') return;
    jump = true; render(playback.resume());
  });
  listen(seek, 'input', () => {
    if(['completed','error'].includes(playback.getState().phase))wantsPlaying=false;
    jump = true; focusPaused = true;
    const frame=playback.seek(Number(seek.value) / 1000);
    render(wantsPlaying&&frame.phase==='paused'?playback.resume():frame);
  });
  listen(speed, 'change', () => render(playback.setSpeed(Number(speed.value))));
  listen(close, 'click', () => api.stop());
  render(playback.getState());
  return Object.freeze(api);
}
