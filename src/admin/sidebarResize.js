const storageKey = 'ltia.portal.sidebarWidth';
const minWidth = 220;
const maxWidth = () => Math.min(400, Math.floor(window.innerWidth * 0.36));
const keyboardStep = 16;

export function bindPortalSidebarResize(handle) {
  const sidebar = handle.parentElement;
  const portal = sidebar.closest('.portal-shell');
  let preferredWidth;
  let drag;

  try {
    const saved = Number(window.localStorage.getItem(storageKey));
    if (Number.isInteger(saved) && saved >= minWidth) preferredWidth = saved;
  } catch {
    // Resizing still works when browser storage is unavailable.
  }

  const sidebarWidth = () => Math.round(sidebar.getBoundingClientRect().width);
  const clampWidth = width => Math.max(minWidth, Math.min(maxWidth(), Math.round(width)));

  function updateRange() {
    if (!handle.offsetWidth) return;
    handle.setAttribute('aria-valuemin', String(minWidth));
    handle.setAttribute('aria-valuemax', String(maxWidth()));
    handle.setAttribute('aria-valuenow', String(sidebarWidth()));
  }

  function renderWidth() {
    if (preferredWidth !== undefined) {
      portal.style.setProperty('--portal-sidebar-width', `${preferredWidth}px`);
    }
    updateRange();
  }

  function setWidth(width) {
    preferredWidth = clampWidth(width);
    renderWidth();
  }

  function saveWidth() {
    if (preferredWidth === undefined) return;
    try {
      window.localStorage.setItem(storageKey, String(preferredWidth));
    } catch {
      // Keep the current width for this page.
    }
  }

  handle.addEventListener('pointerdown', event => {
    if (drag || event.button !== 0 || !event.isPrimary) return;
    handle.focus({ preventScroll: true });
    event.preventDefault();
    drag = { pointerId: event.pointerId, x: event.clientX, width: sidebarWidth() };
    handle.setPointerCapture(event.pointerId);
    portal.classList.add('is-resizing-sidebar');
  });

  handle.addEventListener('pointermove', event => {
    if (drag?.pointerId !== event.pointerId) return;
    setWidth(drag.width + event.clientX - drag.x);
  });

  handle.addEventListener('lostpointercapture', event => {
    if (drag?.pointerId !== event.pointerId) return;
    drag = undefined;
    portal.classList.remove('is-resizing-sidebar');
    saveWidth();
  });

  handle.addEventListener('keydown', event => {
    const widths = {
      ArrowLeft: () => sidebarWidth() - keyboardStep,
      ArrowRight: () => sidebarWidth() + keyboardStep,
      Home: () => minWidth,
      End: maxWidth
    };
    if (!Object.hasOwn(widths, event.key)) return;
    event.preventDefault();
    setWidth(widths[event.key]());
    saveWidth();
  });

  new ResizeObserver(updateRange).observe(sidebar);
  window.addEventListener('resize', updateRange);
  renderWidth();
}
