import test from 'node:test';
import assert from 'node:assert/strict';

const module = await import('../src/journeys/airportOverviewVectors.js').catch(()=>({}));
const c=(x,y)=>({latitude:10+y/111320,longitude:107+x/(111320*Math.cos(10*Math.PI/180)),floorId:'2F'});
test('fan shares one trunk even when gate routes overlap only partly',()=>{
 assert.equal(typeof module.buildOverviewNetwork,'function','missing vector network');
 const n=module.buildOverviewNetwork([
  {coordinates:[c(0,0),c(100,0),c(100,40)]},
  {coordinates:[c(0,0),c(50,0),c(50,40)]}
 ]);
 assert.equal(n.edges.length,4);
 assert.ok(Math.abs(n.edges.reduce((s,e)=>s+e.length,0)-180)<.1);
 assert.equal(n.edges.filter(e=>Math.abs(e.a.latitude-e.b.latitude)<1e-9).length,2);
});
test('network preserves direction and orders branch reveal after the trunk',()=>{
 assert.equal(typeof module.buildOverviewNetwork,'function','missing vector network');
 const n=module.buildOverviewNetwork([{coordinates:[c(0,0),c(80,0),c(80,40)]}]);
 assert.ok(Math.abs(n.edges[1].startDistance-80)<.1);
 assert.ok(Math.abs(n.totalDistance-120)<.1);
 assert.ok(n.edges[0].b.longitude>n.edges[0].a.longitude);
});
test('network omits zero length paths and preserves floor ownership',()=>{
 assert.equal(typeof module.buildOverviewNetwork,'function','missing vector network');
 const n=module.buildOverviewNetwork([{coordinates:[c(0,0),c(0,0),c(30,0)]}]);
 assert.equal(n.edges.length,1);
 assert.ok(n.edges.every(e=>e.a.floorId==='2F'&&e.b.floorId==='2F'));
});
