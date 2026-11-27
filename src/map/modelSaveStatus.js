const SAVING_DELAY = 250;
const SAVED_DURATION = 1600;
const ERROR_TEXT = 'Chưa lưu được thay đổi.';

/**
 * Bounded feedback for persistence status, using caller-owned DOM elements.
 * Wire onStatus to update(status), onError to error(error.message), and the
 * retry button's click handler to persistence.retry() in the caller.
 *
 * Saves shorter than 250ms stay silent. Once saving becomes visible, saved
 * remains visible for 1600ms. Initial/repeated saved statuses never show or
 * extend success feedback. Error is immediate and persists until another state;
 * repeated error statuses preserve the detailed error(message). All messages
 * use textContent. No animation, polling, event listeners or DOM creation.
 *
 * Inject setTimer(callback, milliseconds)/clearTimer(handle) for deterministic
 * tests. dispose() hides feedback, cancels timers and makes later calls inert.
 */
export function createModelSaveStatus({
  element, textElement, retryButton,
  setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
  clearTimer = handle => globalThis.clearTimeout(handle),
}) {
  let state = 'idle';
  let savingVisible = false;
  let disposed = false;
  let generation = 0;
  let showTimer = null;
  let hideTimer = null;

  const cancelTimers = () => {
    generation++;
    if (showTimer !== null) clearTimer(showTimer);
    if (hideTimer !== null) clearTimer(hideTimer);
    showTimer = hideTimer = null;
  };
  const hide = () => {
    element.hidden = true;
    retryButton.hidden = true;
    textElement.textContent = '';
  };
  const show = message => {
    element.dataset.state = state;
    textElement.textContent = message;
    retryButton.hidden = state !== 'error';
    element.hidden = false;
  };
  const error = message => {
    if (disposed) return;
    cancelTimers();
    state = 'error';
    savingVisible = false;
    show(String(message || ERROR_TEXT));
  };
  const update = status => {
    if (disposed || !['saving', 'saved', 'error'].includes(status?.state)) return;
    if (state === status.state) return;
    if (status.state === 'error') { error(ERROR_TEXT); return; }

    const showSaved = state === 'saving' && savingVisible;
    cancelTimers();
    state = status.state;
    savingVisible = false;
    const token = generation;
    if (state === 'saving') {
      hide();
      showTimer = setTimer(() => {
        if (disposed || token !== generation) return;
        showTimer = null;
        savingVisible = true;
        show('Đang lưu model…');
      }, SAVING_DELAY);
    } else if (showSaved) {
      show('Đã lưu model');
      hideTimer = setTimer(() => {
        if (disposed || token !== generation) return;
        hideTimer = null;
        hide();
      }, SAVED_DURATION);
    } else {
      hide();
    }
  };

  element.setAttribute('role', 'status');
  element.setAttribute('aria-live', 'polite');
  element.setAttribute('aria-atomic', 'true');
  retryButton.type = 'button';
  hide();
  return {
    update,
    error,
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelTimers();
      hide();
    },
  };
}
