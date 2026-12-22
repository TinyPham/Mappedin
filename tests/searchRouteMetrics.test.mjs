import test from 'node:test';
import assert from 'node:assert/strict';
import {searchWaypoints, formatRouteMetrics, stepDuration} from '../src/navigation/searchRouteMetrics.js';
import {getEffectiveWayfindingOrigin} from '../src/kiosk/kioskRuntime.js';

test('destination search respects the locked kiosk origin, including coordinates',()=>{
  const kiosk={floorId:'3',latitude:10,longitude:107};
  const start=getEffectiveWayfindingOrigin({isKioskMode:true,origin:kiosk}, 'other');
  assert.deepEqual(searchWaypoints('destination',start,null,[],'WC'),[kiosk,'WC']);
});
test('origin search routes towards the chosen destination and retains stops in order',()=>{
  assert.deepEqual(searchWaypoints('origin','old','Gate',['A','B'],'WC'),['WC','A','B','Gate']);
  assert.deepEqual(searchWaypoints('destination','WC','old',[],'ATM'),['WC','ATM']);
  assert.equal(searchWaypoints('destination',null,null,[],'Gate'),null);
  assert.equal(searchWaypoints('origin',null,null,[],'Gate'),null);
  assert.equal(searchWaypoints('stopover','WC','Gate',[],'ATM'),null);
});
test('step durations include vertical transfers but exclude arrival',()=>{
  assert.equal(stepDuration('walk',14),10);
  assert.equal(stepDuration('elevator',6),30);
  assert.equal(stepDuration('arrival',15),0);
});
test('format estimates without confusing metres and minutes or implying a missing route is zero',()=>{
  assert.equal(formatRouteMetrics(47.6,35,'vn'),'48 m · 35 giây');
  assert.equal(formatRouteMetrics(121,89,'vi'),'121 m · 2 phút');
  assert.equal(formatRouteMetrics(110,60,'en'),'110 m · 1 min');
  assert.equal(formatRouteMetrics(100,null,'vn'),'100 m · Chưa rõ thời gian');
  assert.equal(formatRouteMetrics(null,null,'vn'),'Chưa có lộ trình');
});
