import test from 'node:test';
import assert from 'node:assert/strict';
import {floorRouteMarkers} from '../src/ui/floorRouteMarkers.js';

const a = {floor:{id:'3F'}};
const b = {coordinate:{floorId:'2F'}};

test('no floor markers for incomplete directions including kiosk idle', () => {
  assert.equal(floorRouteMarkers(a, [], null).size, 0);
  assert.equal(floorRouteMarkers(null, [a], b).size, 0);
});

test('route roles follow the endpoints when reversed', () => {
  assert.equal(floorRouteMarkers(a, [], b).get('2F')[0].role, 'destination');
  assert.equal(floorRouteMarkers(b, [], a).get('2F')[0].role, 'origin');
});

test('shared floor preserves all roles and original stop numbers', () => {
  const marks = floorRouteMarkers(a, [a, null, b, a, a], a);
  assert.deepEqual(marks.get('3F'), [
    {role:'origin',number:null}, {role:'stop',number:1}, {role:'stop',number:4},
    {role:'stop',number:5}, {role:'destination',number:null}
  ]);
  assert.deepEqual(marks.get('2F'), [{role:'stop',number:3}]);
});

test('outdoor endpoint has no invented floor', () => {
  assert.deepEqual([...floorRouteMarkers({latitude:10,longitude:107}, [], a).keys()], ['3F']);
});
