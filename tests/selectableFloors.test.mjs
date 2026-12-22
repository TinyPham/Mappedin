import assert from 'node:assert/strict';
import test from 'node:test';

import {
  PASSENGER_FLOOR_IDS,
  isSelectableFloor,
  selectFloorsForDropdown
} from '../src/config/selectableFloors.js';

const passengerFloors = [
  { id: 'm_ac567aa0069af653', name: 'Tang tret [Ga di/den]', elevation: 0 },
  { id: 'm_41a38d6d0411d397', name: 'Tang 1 [Ga den]', elevation: 1 },
  { id: 'm_d4b5674c0b15e099', name: 'Tang 2 [Ga di]', elevation: 2 },
  { id: 'm_1523f7dcde647c40', name: 'Tang 3 [Check-in]', elevation: 3 }
];

test('passenger floor whitelist contains exactly the four approved IDs', () => {
  assert.deepEqual([...PASSENGER_FLOOR_IDS], passengerFloors.map((floor) => floor.id));
});

test('selector accepts the identified overview and four approved passenger floors', () => {
  const overview = { id: 'm_overview', name: 'Overview', elevation: -1 };

  assert.equal(isSelectableFloor(overview, overview.id), true);
  passengerFloors.forEach((floor) => assert.equal(isSelectableFloor(floor, overview.id), true, floor.id));
});

test('selector rejects GF-Asset and every unapproved future floor', () => {
  const overviewId = 'm_overview';
  assert.equal(isSelectableFloor({ id: 'm_5d142f3fe2ef164a', name: 'GF-Asset' }, overviewId), false);
  assert.equal(isSelectableFloor({ id: 'm_future', name: 'New passenger floor' }, overviewId), false);
  assert.equal(isSelectableFloor({ id: 'm_fake_overview', name: 'Overview Asset' }, overviewId), false);
  assert.equal(isSelectableFloor(null, overviewId), false);
});

test('dropdown filtering preserves source order without mutating map data', () => {
  const overview = { id: 'm_overview', name: 'Tong quan', elevation: -1 };
  const gfAsset = { id: 'm_5d142f3fe2ef164a', name: 'GF-Asset', elevation: 0 };
  const source = [overview, passengerFloors[0], gfAsset, passengerFloors[1]];

  assert.deepEqual(
    selectFloorsForDropdown(source, overview.id),
    [overview, passengerFloors[0], passengerFloors[1]]
  );
  assert.equal(source.length, 4);
});

test('current GF doors, flight gates and bus arrivals use the selectable passenger floor', async () => {
  const { TERMINAL_DOORS } = await import('../src/navigation/terminalAccessDoors.js');
  const { default: operations } = await import('../src/config/airportOperations.json', { with: { type: 'json' } });
  const { default: buses } = await import('../src/config/arrivalBusGates.json', { with: { type: 'json' } });
  const { flightGateTargetIds } = await import('../src/navigation/groundFloorGateRoles.js');
  const gf = passengerFloors[0].id;
  const doors = TERMINAL_DOORS.filter(d => d.floorCode === 'GF');
  assert.equal(doors.length, 6);
  assert.ok(doors.every(d => d.floorId === gf));
  assert.equal(doors.find(d => d.code === 'A1').mappedinId, 'e_8465f953ea7e46b1');
  const gates = operations.gates.filter(g => g.floorId === gf);
  assert.equal(gates.length, 7);
  assert.equal(gates.find(g => g.gateNo === 1).mappedinId, 'e_eee0d45b9634afbb');
  for (const area of buses.areas) {
    assert.equal(area.floorId, gf);
    const flight = { ArrDep: 'A', TrafficClass: area.trafficClass, Gate_MappedinID: gates[0].mappedinId };
    assert.deepEqual(flightGateTargetIds({flight, gates, busAreas: buses.areas}), area.spaceIds);
  }
});

test('legacy GF links resolve to the current floor and door without exposing auxiliary floors', async () => {
  const { currentMappedinId } = await import('../src/config/selectableFloors.js');
  assert.equal(currentMappedinId('m_dae8f26a40f6017f'), passengerFloors[0].id);
  assert.equal(currentMappedinId('e_526ae0f4146d9a93'), 'e_8465f953ea7e46b1');
  assert.equal(currentMappedinId(null), null);
  assert.equal(currentMappedinId('m_5d142f3fe2ef164a'), 'm_5d142f3fe2ef164a');
  assert.equal(isSelectableFloor({id:'m_e448414eab3177cc'}), false);
});
