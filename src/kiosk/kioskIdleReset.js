export const DEFAULT_KIOSK_IDLE_RESET_SECONDS = 120;
export const MAX_KIOSK_IDLE_RESET_SECONDS = 86_400;

const activityEvents = ['pointerdown', 'pointermove', 'pointerup', 'wheel', 'keydown', 'input', 'click'];

export function isKioskIdleResetSeconds(value) {
  return Number.isInteger(value) && value >= 1 && value <= MAX_KIOSK_IDLE_RESET_SECONDS;
}

export function installKioskIdleReset({ input, seconds = DEFAULT_KIOSK_IDLE_RESET_SECONDS, onIdle, now = () => performance.now() }) {
  const duration = (isKioskIdleResetSeconds(seconds) ? seconds : DEFAULT_KIOSK_IDLE_RESET_SECONDS) * 1000;
  let timer;
  let deadline;

  function checkDeadline() {
    const remaining = deadline - now();
    if (remaining > 0) {
      timer = setTimeout(checkDeadline, remaining);
      return;
    }
    timer = undefined;
    onIdle();
  }

  function recordActivity(event) {
    if (!event.isTrusted) return;
    deadline = now() + duration;
    timer ??= setTimeout(checkDeadline, duration);
  }

  for (const event of activityEvents) {
    input.addEventListener(event, recordActivity, { capture: true, passive: true });
  }
  return () => {
    clearTimeout(timer);
    for (const event of activityEvents) input.removeEventListener(event, recordActivity, true);
  };
}
