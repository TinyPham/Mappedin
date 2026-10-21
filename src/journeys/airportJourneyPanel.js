/**
 * Nonmodal 2D overview controls. The parent owns playback and navigation.
 * setSimulationState accepts normalized progress (0–1); playing/paused enable pause/resume.
 */
export function mountAirportJourneyPanel({ onStart, onPause, onStop, onSpeedChange, onViewChange } = {}) {
  const trigger = document.getElementById('btn-journey-simulation');
  if (!trigger) return null;

  const triggerAttributes = new Map(['aria-controls', 'aria-expanded', 'aria-haspopup']
    .map(name => [name, trigger.getAttribute(name)]));
  const panel = document.createElement('section');
  panel.id = 'airport-journey-dialog';
  panel.className = 'airport-overview-popover';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'false');
  panel.setAttribute('aria-labelledby', 'airport-overview-title');
  panel.hidden = true;
  panel.innerHTML = `
    <header class="airport-overview-header">
      <div class="airport-overview-heading">
        <strong id="airport-overview-title">Mô phỏng luồng hành khách</strong>
        <small class="airport-overview-scenario">Tổng quan nhà ga T1</small>
      </div>
      <button class="airport-overview-close" type="button" aria-label="Đóng mô phỏng">×</button>
    </header>
    <div class="airport-overview-flows" role="group" aria-label="Chọn luồng hành khách">
      <button type="button" data-flow="departure" aria-pressed="false">Luồng đi</button>
      <button type="button" data-flow="arrival" aria-pressed="false">Luồng đến</button>
      <button type="button" data-flow="transfer" aria-pressed="false">Nối chuyến</button>
    </div>
    <div class="airport-overview-fields">
      <label class="airport-overview-field" data-traffic-group>Loại chuyến
        <select data-field="trafficClass">
          <option value="domestic">Nội địa</option><option value="international">Quốc tế</option>
        </select>
      </label>
      <label class="airport-overview-field" data-transfer-group hidden>Kiểu nối chuyến
        <select data-field="transferKind">
          <option value="II">Quốc tế → quốc tế</option><option value="DI">Nội địa → quốc tế</option>
          <option value="DD">Nội địa → nội địa</option><option value="ID">Quốc tế → nội địa</option>
        </select>
      </label>
      <label class="airport-overview-field" data-variant-group hidden>Luồng quốc tế → nội địa
        <select data-field="variant">
          <option value="public">Nhận hành lý / check-in lại</option>
          <option value="dedicated">Miễn thị thực · lối riêng</option>
        </select>
      </label>
    </div>
    <div class="airport-overview-settings">
      <span class="airport-overview-view-label">Mặt bằng 2D</span>
      <label class="airport-overview-speed">Tốc độ
        <select data-speed><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option></select>
      </label>
    </div>
    <p class="airport-overview-caption" role="status" aria-live="polite" aria-atomic="true">Chọn một luồng để bắt đầu mô phỏng.</p>
    <p class="airport-overview-error" role="alert" aria-atomic="true" hidden></p>
    <div class="airport-overview-progress-row">
      <progress class="airport-overview-progress" max="1" value="0" aria-label="Tiến độ mô phỏng"></progress>
      <span class="airport-overview-progress-value" aria-hidden="true">0%</span>
    </div>
    <div class="airport-overview-playback">
      <button class="airport-overview-pause" type="button" aria-pressed="false" disabled>Tạm dừng</button>
      <button class="airport-overview-restart" type="button" disabled>Chạy lại</button>
    </div>
    <footer class="airport-overview-footer">Mô phỏng tổng quan · Khai thác toàn bộ</footer>`;
  document.body.append(panel);
  trigger.setAttribute('aria-controls', panel.id);
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-haspopup', 'dialog');

  const $ = selector => panel.querySelector(selector);
  const flows = [...panel.querySelectorAll('[data-flow]')];
  const traffic = $('[data-field="trafficClass"]');
  const transfer = $('[data-field="transferKind"]');
  const variant = $('[data-field="variant"]');
  const caption = $('.airport-overview-caption');
  const errorMessage = $('.airport-overview-error');
  const progress = $('.airport-overview-progress');
  const pause = $('.airport-overview-pause');
  const restart = $('.airport-overview-restart');
  let journeyKind = null, destroyed = false, startVersion = 0;
  let placementFrame = null, startError = '';
  let state = { status: 'idle', caption: '', progress: 0, title: 'Tổng quan nhà ga T1', error: '' };

  const selection = () => ({
    journeyKind, trafficClass: traffic.value, transferKind: transfer.value, variant: variant.value
  });

  const placePanel = () => {
    if (destroyed || panel.hidden) return;
    const viewport = window.visualViewport;
    const width = viewport?.width ?? window.innerWidth;
    const height = viewport?.height ?? window.innerHeight;
    const leftEdge = (viewport?.offsetLeft ?? 0) + 8;
    const topEdge = (viewport?.offsetTop ?? 0) + 8;
    const box = trigger.getBoundingClientRect();
    const availableWidth = Math.max(0, Math.min(width - 16, box.left - leftEdge - 12));
    panel.style.maxWidth = `${availableWidth}px`;
    panel.style.maxHeight = `${Math.max(0, height - 16)}px`;
    const panelBox = panel.getBoundingClientRect();
    panel.style.left = `${Math.max(leftEdge, Math.min(leftEdge + width - 16 - panelBox.width, box.left - panelBox.width - 12))}px`;
    panel.style.top = `${Math.max(topEdge, Math.min(topEdge + height - 16 - panelBox.height, box.top))}px`;
  };
  const schedulePlacement = () => {
    if (destroyed || panel.hidden || placementFrame !== null) return;
    placementFrame = window.requestAnimationFrame(() => {
      placementFrame = null;
      placePanel();
    });
  };
  const render = () => {
    if (destroyed) return;
    flows.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.flow === journeyKind)));
    $('[data-traffic-group]').hidden = journeyKind === 'transfer';
    $('[data-transfer-group]').hidden = journeyKind !== 'transfer';
    $('[data-variant-group]').hidden = journeyKind !== 'transfer' || transfer.value !== 'ID';
    $('.airport-overview-scenario').textContent = state.title || 'Tổng quan nhà ga T1';
    const fallbackCaption = {
      playing: 'Đang mô phỏng luồng hành khách.', paused: 'Mô phỏng đang tạm dừng.',
      loading: 'Đang chuẩn bị mô phỏng.', complete: 'Mô phỏng đã hoàn tất.',
      stopped: 'Mô phỏng đã dừng.', error: 'Không thể phát mô phỏng.'
    };
    const nextCaption = state.caption || fallbackCaption[state.status] || 'Chọn một luồng để bắt đầu mô phỏng.';
    if (caption.textContent !== nextCaption) caption.textContent = nextCaption;
    const error = startError || state.error;
    const nextError = error ? String(error) : '';
    if (errorMessage.textContent !== nextError) errorMessage.textContent = nextError;
    errorMessage.hidden = !error;
    const fraction = Number.isFinite(state.progress) ? Math.max(0, Math.min(1, state.progress)) : 0;
    const percentage = `${Math.round(fraction * 100)}%`;
    progress.value = fraction;
    progress.setAttribute('aria-valuemin', '0');
    progress.setAttribute('aria-valuemax', '1');
    progress.setAttribute('aria-valuenow', String(fraction));
    progress.setAttribute('aria-valuetext', percentage);
    $('.airport-overview-progress-value').textContent = percentage;
    const paused = state.status === 'paused';
    pause.textContent = paused ? 'Tiếp tục' : 'Tạm dừng';
    pause.setAttribute('aria-pressed', String(paused));
    pause.disabled = panel.hidden || !journeyKind || !['playing', 'paused'].includes(state.status);
    restart.disabled = panel.hidden || !journeyKind;
    [pause, restart].forEach(button => button.setAttribute('aria-disabled', String(button.disabled)));
    panel.setAttribute('aria-busy', String(state.status === 'loading'));
    schedulePlacement();
  };

  const start = () => {
    if (destroyed || panel.hidden || !journeyKind) return;
    const version = ++startVersion;
    startError = '';
    render();
    const reportFailure = () => {
      if (destroyed || panel.hidden || version !== startVersion) return;
      startError = 'Không thể bắt đầu mô phỏng. Hãy thử lại.';
      render();
    };
    try {
      // Success never writes state: even a synchronous parent update must remain authoritative.
      Promise.resolve(onStart?.(selection())).catch(reportFailure);
    } catch {
      reportFailure();
    }
  };
  flows.forEach(button => button.addEventListener('click', () => {
    journeyKind = button.dataset.flow;
    start();
  }));
  [traffic, transfer, variant].forEach(field => field.addEventListener('change', () => {
    render();
    if (journeyKind) start();
  }));
  pause.addEventListener('click', () => { if (!pause.disabled) onPause?.(); });
  restart.addEventListener('click', start);
  $('[data-speed]').addEventListener('change', event => onSpeedChange?.(Number(event.target.value)));

  const close = () => {
    if (destroyed || panel.hidden) return;
    ++startVersion;
    panel.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    startError = '';
    if (placementFrame !== null) window.cancelAnimationFrame(placementFrame);
    placementFrame = null;
    render();
    trigger.focus({ preventScroll: true });
    onStop?.();
  };
  const toggle = () => {
    if (destroyed) return;
    if (!panel.hidden) { close(); return; }
    panel.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    render();
    placePanel();
    (flows.find(button => button.dataset.flow === journeyKind) || flows[0]).focus({ preventScroll: true });
  };
  const onKeyDown = event => {
    if (!panel.hidden && event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  };
  trigger.addEventListener('click', toggle);
  $('.airport-overview-close').addEventListener('click', close);
  document.addEventListener('keydown', onKeyDown);
  window.addEventListener('resize', schedulePlacement);
  window.addEventListener('scroll', schedulePlacement, true);
  const viewport = window.visualViewport;
  viewport?.addEventListener('resize', schedulePlacement);
  viewport?.addEventListener('scroll', schedulePlacement);
  const resizeObserver = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedulePlacement);
  resizeObserver?.observe(panel);
  resizeObserver?.observe(trigger);
  if (trigger.parentElement) resizeObserver?.observe(trigger.parentElement);
  render();

  return {
    setSimulationState(update = {}) {
      if (destroyed) return;
      // An explicit parent error update replaces or clears a local start rejection.
      if (Object.prototype.hasOwnProperty.call(update, 'error')) startError = '';
      for (const key of ['status', 'caption', 'progress', 'title', 'error']) {
        if (Object.prototype.hasOwnProperty.call(update, key)) state[key] = update[key];
      }
      render();
    },
    // Compatibility hooks deliberately leave physical routes and navigation preferences to the parent.
    setRoute() {},
    setPosition() {},
    getView: () => '2d',
    destroy() {
      if (destroyed) return;
      try { close(); } finally {
        destroyed = true;
        ++startVersion;
        if (placementFrame !== null) window.cancelAnimationFrame(placementFrame);
        resizeObserver?.disconnect();
        trigger.removeEventListener('click', toggle);
        document.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('resize', schedulePlacement);
        window.removeEventListener('scroll', schedulePlacement, true);
        viewport?.removeEventListener('resize', schedulePlacement);
        viewport?.removeEventListener('scroll', schedulePlacement);
        for (const [name, value] of triggerAttributes) {
          if (value === null) trigger.removeAttribute(name);
          else trigger.setAttribute(name, value);
        }
        panel.remove();
      }
    }
  };
}
