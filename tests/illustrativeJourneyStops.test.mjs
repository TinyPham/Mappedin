import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveIllustrativeJourneyStops } from '../src/journeys/illustrativeJourneyStops.js';

const floors = [{ id: 'departures', name: 'Tầng đi' }, { id: 'arrivals', name: 'Tầng đến' }];
const objects = [
  { id: 'counter-1', floor: floors[0], coordinate: { latitude: 10.7, longitude: 107.1 } },
  { id: 'gate-dom', floor: floors[0], coordinate: { latitude: 10.71, longitude: 107.11 } },
  { id: 'gate-int', floor: floors[0], coordinate: { latitude: 10.72, longitude: 107.12 } },
  { id: 'belt-dom', floor: floors[1], anchor: { latitude: 10.73, longitude: 107.13 } },
  { id: 'belt-int', floor: floors[1], anchor: { latitude: 10.74, longitude: 107.14 } },
];
const mapData = { getByType(type) { return type === 'floor' ? floors : type === 'space' ? objects : []; } };
const config = {
  counters: [{ mappedinId: 'counter-1', island: 'A', trafficClass: 'domestic' }],
  gates: [
    { mappedinId: 'gate-dom', floorId: 'departures', gateNo: 1, trafficClass: 'domestic' },
    { mappedinId: 'gate-int', floorId: 'departures', gateNo: 2, trafficClass: 'international' },
  ],
  belts: [
    { mappedinId: 'belt-dom', beltNo: 1, trafficClass: 'domestic' },
    { mappedinId: 'belt-int', beltNo: 2, trafficClass: 'international' },
  ],
  zones: [
    { role: 'domestic-security', floorId: 'departures', geometry: { geometry: { type: 'Polygon', coordinates: [[[107.1, 10.7], [107.2, 10.7], [107.1, 10.8]]] } } },
    { role: 'immigration', floorId: 'arrivals', geometry: { geometry: { type: 'Polygon', coordinates: [[[107.11, 10.77], [107.12, 10.77], [107.12, 10.78]]] } } },
  ],
  profiles: { 'full-t1': { openGateNos: [1, 2], openIslands: ['A'] } },
};

test('departure illustration resolves actual counter, security polygon and gate positions', () => {
  const steps = [{ role: 'checkin' }, { role: 'domestic-security' }, { role: 'departure-gate' }];
  const stops = resolveIllustrativeJourneyStops({ mapData, config, steps, preferences: { profileId: 'full-t1', journeyKind: 'departure', trafficClass: 'domestic' } });
  assert.deepEqual(stops.map(s => s.role), steps.map(s => s.role));
  assert.deepEqual(stops.map(s => s.coordinate.floorId), ['departures', 'departures', 'departures']);
  assert.equal(stops[0].coordinate.latitude, 10.7);
  assert.ok(stops[1].coordinate.latitude > 10.7);
  assert.equal(stops[2].coordinate.longitude, 107.11);
});

test('arrival and transit use the proper traffic type for luggage and gates', () => {
  const arrival = resolveIllustrativeJourneyStops({ mapData, config, steps: [{ role: 'baggage' }, { role: 'immigration' }], preferences: { journeyKind: 'arrival', trafficClass: 'international' } });
  assert.equal(arrival[0].coordinate.longitude, 107.14);
  assert.equal(arrival[1].coordinate.floorId, 'arrivals');
  const transfer = resolveIllustrativeJourneyStops({ mapData, config, steps: [{ role: 'baggage' }, { role: 'departure-gate' }], preferences: { journeyKind: 'transfer', transferFrom: 'domestic', transferTo: 'international', trafficClass: 'domestic' } });
  assert.equal(transfer[0].coordinate.longitude, 107.13);
  assert.equal(transfer[1].coordinate.longitude, 107.12);
});

test('missing stage geometry stays unlocated and never fabricates a map path', () => {
  const stops = resolveIllustrativeJourneyStops({ mapData, config, steps: [{ role: 'health' }, { role: 'departure-gate' }], preferences: { journeyKind: 'transfer', transferTo: 'domestic' } });
  assert.equal(stops[0].coordinate, null);
  assert.equal(stops[1].coordinate.floorId, 'departures');
  assert.equal('coordinates' in stops[1], false);
});
