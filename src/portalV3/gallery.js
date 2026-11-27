function imageUrl(value, base) {
  if (typeof value !== 'string' || !value.trim() || /^null$/i.test(value.trim())) return null;
  try {
    const url = new URL(value, base);
    if (['http:', 'https:', 'blob:'].includes(url.protocol) ||
        /^data:image\/(?:png|jpeg|webp|gif|avif)[;,]/i.test(url.href)) return url.href;
  } catch {
    return null;
  }
  return null;
}

function localizedText(values, locale) {
  if (!values || typeof values !== 'object') return '';
  const language = String(locale).trim().toLowerCase();
  const base = language.split('-')[0];
  const texts = new Map(Object.entries(values).filter(([, value]) => typeof value === 'string' && value.trim())
    .map(([key, value]) => [key.toLowerCase(), value]));
  return texts.get(language) || texts.get(base === 'vn' ? 'vi' : base) || texts.get('vi') || texts.get('vn') || '';
}

export function mountPlaceGallery(container, { items = [], legacyUrl, intervalMs = 10000, locale = 'vi' } = {}) {
  const doc = container.ownerDocument;
  const view = doc.defaultView;
  const slides = [];
  for (const item of items ?? []) {
    const url = imageUrl(item?.url, doc.baseURI);
    if (url) slides.push({ ...item, url });
  }
  let fallback = imageUrl(legacyUrl, doc.baseURI);
  if (slides.some(slide => slide.url === fallback)) fallback = null;
  if (!slides.length && !fallback) return () => {};

  const lifetime = new view.AbortController();
  const { signal } = lifetime;
  const motion = view.matchMedia('(prefers-reduced-motion: reduce)');
  const listen = (node, event, action) => node.addEventListener(event, action, { signal });
  const root = doc.createElement('section');
  root.className = 'place-gallery';
  root.setAttribute('aria-label', 'Bộ ảnh địa điểm');
  const figure = doc.createElement('figure');
  figure.style.margin = '0';
  const caption = doc.createElement('figcaption');
  const message = doc.createElement('p');
  message.setAttribute('role', 'status');
  message.hidden = true;
  const controls = doc.createElement('div');
  controls.className = 'place-gallery-controls';
  Object.assign(controls.style, { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem', marginBlockStart: '0.5rem' });
  const position = doc.createElement('span');
  position.setAttribute('aria-atomic', 'true');

  let current = Math.max(0, slides.findIndex(slide => slide.cover === true));
  let image;
  let timer;
  let loaded = false;
  let paused = false;
  let hovered = false;
  let touchStart;
  const canRotate = Number.isFinite(intervalMs) && intervalMs > 0 && intervalMs <= 2147483647;

  function button(text, action) {
    const element = doc.createElement('button');
    element.type = 'button';
    element.textContent = text;
    element.style.minBlockSize = '2.75rem';
    listen(element, 'click', action);
    return element;
  }

  function stopTimer() {
    view.clearTimeout(timer);
    timer = undefined;
  }

  function schedule() {
    stopTimer();
    if (signal.aborted || !loaded || !canRotate || motion.matches || paused || hovered || touchStart ||
        doc.hidden || root.contains(doc.activeElement) || slides.length < 2) return;
    timer = view.setTimeout(() => step(1), intervalMs);
  }

  function step(direction, announce = false) {
    if (slides.length < 2) return;
    current = (current + direction + slides.length) % slides.length;
    show(announce, direction);
  }

  const previous = button('Ảnh trước', () => step(-1, true));
  const next = button('Ảnh tiếp theo', () => step(1, true));
  const pause = button('Tạm dừng chuyển ảnh', () => {
    paused = !paused;
    pause.textContent = paused ? 'Tiếp tục chuyển ảnh' : 'Tạm dừng chuyển ảnh';
    schedule();
  });
  controls.append(previous, position, next, pause);
  root.append(figure, message);
  container.append(root);

  function updateControls() {
    if (slides.length < 2) {
      if (controls.contains(doc.activeElement)) root.focus();
      controls.remove();
      return;
    }
    if (controls.parentNode !== root) root.append(controls);
    pause.hidden = !canRotate || motion.matches;
    if (pause.hidden && doc.activeElement === pause) next.focus();
  }

  function show(announce = false, direction = 1) {
    stopTimer();
    loaded = false;
    const slide = slides[current] ?? (fallback ? { url: fallback } : null);
    if (!slides.length) fallback = null;
    figure.hidden = !slide;
    message.hidden = Boolean(slide);
    position.setAttribute('aria-live', announce ? 'polite' : 'off');
    position.textContent = `Ảnh ${current + 1} / ${slides.length}`;
    updateControls();
    if (!slide) {
      figure.replaceChildren();
      image = undefined;
      message.textContent = 'Không thể tải ảnh địa điểm.';
      return;
    }

    const element = doc.createElement('img');
    image = element;
    element.className = 'place-gallery-image';
    element.alt = localizedText(slide.alt, locale) || 'Ảnh địa điểm';
    Object.assign(element.style, { display: 'block', width: '100%', maxHeight: '20rem', objectFit: 'cover', touchAction: 'pan-y pinch-zoom' });
    element.decoding = 'async';
    element.draggable = false;
    caption.textContent = localizedText(slide.caption, locale);
    caption.hidden = !caption.textContent;
    figure.replaceChildren(element, caption);
    element.addEventListener('load', () => {
      if (signal.aborted || element !== image) return;
      loaded = true;
      schedule();
    }, { once: true });
    element.addEventListener('error', () => {
      if (signal.aborted || element !== image) return;
      if (slides.length) {
        slides.splice(current, 1);
        if (slides.length) current = (current + (direction < 0 ? -1 : 0) + slides.length) % slides.length;
      }
      show(announce, direction);
    }, { once: true });
    element.src = slide.url;
  }

  root.tabIndex = -1;
  listen(root, 'keydown', event => {
    if (slides.length < 2 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    step(event.key === 'ArrowLeft' ? -1 : 1, true);
  });
  listen(root, 'focusin', schedule);
  listen(root, 'focusout', () => view.queueMicrotask(schedule));
  listen(root, 'mouseenter', () => { hovered = true; schedule(); });
  listen(root, 'mouseleave', () => { hovered = false; schedule(); });
  listen(doc, 'visibilitychange', schedule);
  listen(motion, 'change', () => { updateControls(); schedule(); });
  listen(figure, 'touchstart', event => {
    touchStart = event.touches.length === 1 ? event.touches[0] : undefined;
    schedule();
  });
  listen(figure, 'touchcancel', () => { touchStart = undefined; schedule(); });
  listen(figure, 'touchend', event => {
    const start = touchStart;
    touchStart = undefined;
    const end = start && Array.from(event.changedTouches).find(touch => touch.identifier === start.identifier);
    if (end) {
      const dx = end.clientX - start.clientX;
      const dy = end.clientY - start.clientY;
      if (Math.abs(dx) >= 40 && Math.abs(dx) > Math.abs(dy)) return step(dx < 0 ? 1 : -1, true);
    }
    schedule();
  });
  show();

  return () => {
    lifetime.abort();
    stopTimer();
    image = undefined;
    root.remove();
  };
}
