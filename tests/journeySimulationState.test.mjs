import test from 'node:test';
import assert from 'node:assert/strict';
import { simulationPreferences, hasPlayableJourneyRoute } from '../src/journeys/journeySimulationState.js';

const coords = [
  { latitude: 10.8, longitude: 106.8, floorId: 'F1' },
  { latitude: 10.81, longitude: 106.81, floorId: 'F2' }
];
const createRoute = (preferences, overrides = {}) => ({
  context: { ...simulationPreferences(preferences) },
  coordinates: coords,
  procedureVerified: true,
  ...overrides
});

test('preference selection normalizes arrival and departure modes', () => {
  for (const journeyKind of ['arrival', 'departure']) {
    const values = simulationPreferences({ journeyKind, trafficClass: 'international', profileId: 'full-t1' });
    assert.equal(values.journeyKind, journeyKind);
    assert.equal(values.trafficClass, 'international');
    assert.equal(values.requireProcedure, true);
    assert.equal(values.transferFrom, undefined);
  }
  assert.equal(simulationPreferences({ journeyKind: 'physical' }).requireProcedure, false);
});

test('all four transfers use correct source and destination traffic', () => {
  for (const code of ['II', 'DI', 'DD', 'ID']) {
    const values = simulationPreferences({ journeyKind: 'transfer', transferKind: code });
    assert.equal(values.transferFrom, code[0] === 'I' ? 'international' : 'domestic');
    assert.equal(values.transferTo, code[1] === 'I' ? 'international' : 'domestic');
    assert.equal(values.trafficClass, values.transferFrom);
  }
});

test('only a verified procedure route matching selected mode can play', () => {
  for (const journeyKind of ['arrival', 'departure', 'transfer']) {
    const values = simulationPreferences({ journeyKind, transferKind: 'DI', trafficClass: 'domestic', profileId: 'full-t1' });
    const route = createRoute(values);
    assert.equal(hasPlayableJourneyRoute(route, values), true);
    assert.equal(hasPlayableJourneyRoute({ ...route, procedureVerified: false }, values), false);
    assert.equal(hasPlayableJourneyRoute({ ...route, coordinates: coords.slice(0, 1) }, values), false);
    assert.equal(hasPlayableJourneyRoute({ ...route, coordinates: [coords[0], { ...coords[1], latitude: NaN }] }, values), false);
    assert.equal(hasPlayableJourneyRoute({ ...route, coordinates: [{ ...coords[0], floorId: null }, coords[1]] }, values), false);
    assert.equal(hasPlayableJourneyRoute({ ...route, context: { ...route.context, profileId: 'initial-operations' } }, values), false);
    assert.equal(hasPlayableJourneyRoute({ ...route, context: { ...route.context, journeyKind: 'physical' } }, values), false);
    assert.equal(hasPlayableJourneyRoute({ ...route, context: { ...route.context, trafficClass: 'international' } }, values), false);
    if (journeyKind === 'transfer') {
      const changed = values.transferTo === 'domestic' ? 'international' : 'domestic';
      assert.equal(hasPlayableJourneyRoute({ ...route, context: { ...route.context, transferTo: changed } }, values), false);
    }
  }
  assert.equal(hasPlayableJourneyRoute(null, simulationPreferences({ journeyKind: 'arrival' })), false);
});
