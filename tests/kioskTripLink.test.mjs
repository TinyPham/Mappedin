import test from 'node:test';
import assert from 'node:assert/strict';
import {mobileOrigin, parseTrip, tripFragment, tripUrl} from '../src/kiosk/tripLink.js';

test('phone link keeps order, lift preference and language without kiosk identity', () => {
  const nodes = [{id:'s_B25'}, {id:'c_234',floor:'m_3'}, {id:'ar_6'}];
  const hash = tripFragment('venue', nodes, true, 'car');
  const url = new URL(tripUrl('https://map.example.org', 'ja', hash));
  assert.equal(url.search, '?lang=ja');
  assert.equal(url.pathname, '/');
  const trip = parseTrip(url.hash, 'venue');
  assert.deepEqual(trip.nodes.map(n=>n.id), nodes.map(n=>n.id));
  assert.equal(trip.nodes[1].floor,'m_3');
  assert.equal(trip.accessible, true);
  assert.equal(parseTrip(hash, 'different'), null);
});

test('coordinate origins and outdoor modes round trip without labels', () => {
  const nodes = [{floor:'m_3',latitude:10.42,longitude:106.4}, {floor:'',latitude:-12.01,longitude:4}];
  const hash = tripFragment('venue', nodes, false, 'pedestrian');
  assert.deepEqual(parseTrip(hash, 'venue'), {nodes, accessible:false, mode:'pedestrian'});
});

test('reject malformed, incomplete, oversized and unknown trips before routing', () => {
  for (const token of ['a','a~b~c~d~e~f~g~h','a~%00','a~<img>','a~m_3,91,0','a~,0,-181','a~,NaN,1','~b']) {
    assert.equal(parseTrip('#trip=1~venue~0~car~'+token,'venue'),null);
  }
  assert.equal(parseTrip('#trip=2~venue~0~car~a~b','venue'),null);
  assert.equal(parseTrip('#trip=1~venue~0~flight~a~b','venue'),null);
});

test('allow guest LAN and public origins, reject loopback, paths, credentials and query strings', () => {
  for (const value of ['http://localhost:3000','http://127.0.0.1','http://[::1]','https://user@map.example','https://map.example/admin','https://map.example?key=1','file:///tmp']) {
    assert.equal(mobileOrigin(value),null);
  }
  assert.equal(mobileOrigin('http://192.168.1.2:3000'),'http://192.168.1.2:3000');
});
