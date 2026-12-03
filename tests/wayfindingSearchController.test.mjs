import assert from 'node:assert/strict';
import test from 'node:test';
import { createWayfindingSearchController } from '../src/ui/wayfindingSearchController.js';

const origin = { role: 'origin', index: -1 };
const destination = { role: 'destination', index: -1 };

function setup(options = {}) {
  const results = [];
  const chosen = [];
  const gpsCallbacks = [];
  const controller = createWayfindingSearchController({
    findIndoor: (query, context) => [{ name: context.role }],
    getApiKey: () => '',
    renderResults: (result, actions) => results.push({ result, actions }),
    geolocation: { getCurrentPosition: callback => gpsCallbacks.push(callback) },
    onChoose: (...args) => chosen.push(args),
    delayMs: 1,
    ...options,
  });
  return { controller, results, chosen, gpsCallbacks };
}

test('changing search fields aborts the old lookup and ignores a response that still arrives', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  const { controller, results } = setup({
    getApiKey: () => 'fixture',
    lookupOutdoor: (query, { signal }) =>
      new Promise(resolve => requests.push({ query, signal, resolve })),
  });

  controller.search('old place', origin);
  t.mock.timers.tick(1);
  controller.search('new place', destination);
  t.mock.timers.tick(1);
  assert.deepEqual(requests.map(({ query }) => query), ['old place', 'new place']);
  assert.equal(requests[0].signal.aborted, true);

  requests[0].resolve([{ name: 'stale', latitude: 10, longitude: 106 }]);
  requests[1].resolve([{ name: 'current', latitude: 11, longitude: 107 }]);
  await Promise.resolve();
  assert.deepEqual(results.map(({ result }) => [result.context.role, result.pending, result.outdoor[0]?.name]), [
    ['origin', true, undefined],
    ['destination', true, undefined],
    ['destination', false, 'current'],
  ]);
});

test('coordinate search works without a provider key and chooses the active stopover', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { controller, results, chosen } = setup({
    lookupOutdoor: () => assert.fail('coordinate searches should resolve locally'),
  });
  const stopover = { role: 'stopover', index: 1 };
  controller.search('10.8, 106.7', stopover);
  t.mock.timers.tick(1);
  await Promise.resolve();
  const { result, actions } = results.at(-1);
  assert.deepEqual(result.outdoor, [{
    latitude: 10.8, longitude: 106.7, name: 'Vị trí theo tọa độ', label: 'Vị trí theo tọa độ',
  }]);
  actions.choose(result.outdoor[0]);
  assert.deepEqual(chosen, [[result.outdoor[0], stopover, false]]);
});

test('editing a search cancels its GPS fix and a kiosk origin stays locked', () => {
  const { controller, results, chosen, gpsCallbacks } = setup({
    isSearchLocked: context => context.role === 'origin',
    isLocationLocked: context => context.role === 'origin',
  });
  controller.search('gate', origin);
  assert.equal(results.length, 0);

  controller.search('', destination);
  results.at(-1).actions.useLocation();
  assert.equal(controller.getLocationState().pending, true);
  controller.search('', destination);
  assert.equal(controller.getLocationState().pending, true);
  controller.search('A', destination, true);
  assert.equal(controller.getLocationState().enabled, false);
  gpsCallbacks[0]({ coords: { latitude: 10.8, longitude: 106.7 } });
  assert.deepEqual(chosen, []);
});

test('a current GPS fix selects the route field and stays enabled until toggled off', () => {
  const { controller, results, chosen, gpsCallbacks } = setup();
  controller.search('', destination);
  const { actions } = results.at(-1);
  actions.useLocation();
  gpsCallbacks[0]({ coords: { latitude: 10.8, longitude: 106.7 } });
  assert.deepEqual(chosen, [[{
    latitude: 10.8, longitude: 106.7, name: 'Vị trí của tôi', label: 'Vị trí của tôi',
  }, destination, true]]);
  assert.deepEqual(controller.getLocationState(), { enabled: true, pending: false, context: destination });
  actions.useLocation();
  assert.deepEqual(controller.getLocationState(), { enabled: false, pending: false, context: null });
});
