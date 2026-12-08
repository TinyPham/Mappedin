import assert from 'node:assert/strict';
import { test } from 'node:test';
import { installKioskIdleReset } from '../src/kiosk/kioskIdleReset.js';

function guestInput(target, type) {
  const event = new Event(type);
  Object.defineProperty(event, 'isTrusted', { value: true });
  target.dispatchEvent(event);
}

test('kiosk returns home once after the configured period following the last interaction', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const input = new EventTarget();
  let resets = 0;
  const stop = installKioskIdleReset({ input, seconds: 5, onIdle: () => resets++, now: Date.now });

  input.dispatchEvent(new Event('click'));
  t.mock.timers.tick(5000);
  assert.equal(resets, 0);
  guestInput(input, 'pointerdown');
  t.mock.timers.tick(3000);
  guestInput(input, 'pointermove');
  t.mock.timers.tick(1000);
  guestInput(input, 'keydown');
  t.mock.timers.tick(4999);
  assert.equal(resets, 0);
  t.mock.timers.tick(1);
  assert.equal(resets, 1);
  t.mock.timers.tick(10000);
  assert.equal(resets, 1);
  stop();
});

test('missing timeout uses 120 seconds and cleanup cancels a pending reset', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const input = new EventTarget();
  let resets = 0;
  const stop = installKioskIdleReset({ input, onIdle: () => resets++, now: Date.now });
  guestInput(input, 'wheel');
  t.mock.timers.tick(119999);
  assert.equal(resets, 0);
  t.mock.timers.tick(1);
  assert.equal(resets, 1);
  guestInput(input, 'pointerdown');
  stop();
  t.mock.timers.tick(120000);
  assert.equal(resets, 1);
});
