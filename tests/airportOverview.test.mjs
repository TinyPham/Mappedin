import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolveAirportOverview} from '../src/journeys/airportOverviewScenarios.js';
import {buildAirportOverviewScene} from '../src/journeys/airportOverviewScene.js';

test('full departure goes through 3F then 2F; international has emigration',()=>{
 const dom=resolveAirportOverview({journeyKind:'departure',trafficClass:'domestic'});
 const intl=resolveAirportOverview({journeyKind:'departure',trafficClass:'international'});
 assert.deepEqual(dom.regions.map(r=>r.level),['3F','3F','3F','2F']);
 assert.equal(dom.regions.some(r=>r.role==='emigration'),false);
 assert.equal(intl.regions.some(r=>r.role==='emigration'&&r.level==='3F'),true);
 assert.equal(intl.profileId,'full-t1');
});
test('II stays airside, public transfers recheck at 3F, exempt ID immigrates on 2F',()=>{
 const ii=resolveAirportOverview({journeyKind:'transfer',transferKind:'II'});
 assert.equal(ii.regions.some(r=>['immigration','baggage','checkin','public'].includes(r.role)),false);
 assert.deepEqual([...new Set(ii.regions.map(r=>r.level))],['1F','2F']);
 for(const transferKind of ['DI','DD','ID']){
  const s=resolveAirportOverview({journeyKind:'transfer',transferKind});
  assert.ok(s.regions.some(r=>r.role==='public'&&r.level==='1F'));
  assert.ok(s.regions.some(r=>r.role==='checkin'&&r.level==='3F'));
 }
 const id=resolveAirportOverview({journeyKind:'transfer',transferKind:'ID',variant:'dedicated'});
 assert.ok(id.regions.some(r=>r.role==='dedicated-immigration'&&r.level==='2F'));
 assert.equal(id.regions.some(r=>r.role==='public'||r.role==='checkin'),false);
});
test('overview rejects unsupported choices instead of pretending to run',()=>{
 assert.throws(()=>resolveAirportOverview({journeyKind:'bogus'}));
 assert.throws(()=>resolveAirportOverview({journeyKind:'transfer',transferKind:'XX'}));
});
const floors=['GF','1F','2F','3F'].map(name=>({id:name,name}));
const space=(id,floor,latitude,longitude)=>({id,floor:floors.find(f=>f.id===floor),center:{latitude,longitude,floorId:floor}});
const objects=[space('checkin-A','3F',10.772,107.038),space('checkin-C','3F',10.773,107.04),space('security','3F',10.7722,107.038),
 space('gate-3','2F',10.772,107.034),space('gate-4','2F',10.772,107.035),space('gate-1','GF',10.772,107.038),
 space('gate-9','1F',10.772,107.036),space('gate-45','2F',10.773,107.041)];
const config={counters:[{mappedinId:'checkin-A',island:'A',trafficClass:'domestic'},{mappedinId:'checkin-C',island:'C',trafficClass:'international'}],
 gates:[{mappedinId:'gate-3',gateNo:3,trafficClass:'domestic',floorId:'2F'},
 {mappedinId:'gate-4',gateNo:4,trafficClass:'domestic',floorId:'2F'},
 {mappedinId:'gate-1',gateNo:1,trafficClass:'domestic',floorId:'GF'},
 {mappedinId:'gate-9',gateNo:9,trafficClass:'international',floorId:'1F'},
 {mappedinId:'gate-45',gateNo:45,trafficClass:null,floorId:'2F'}],
 zones:[{id:'security',role:'domestic-security',floorId:'3F'},{id:'checkin-C',role:'international-security',floorId:'3F'}],belts:[]};
const mapData={getByType:t=>t==='floor'?floors:t==='space'?objects:[]};
test('scene creates multiple gate branches on real floors without route approval',()=>{
 const scene=buildAirportOverviewScene({mapData,config,selection:{journeyKind:'departure',trafficClass:'domestic'}});
 const branches=scene.chapters.flatMap(c=>c.paths).filter(p=>p.gateNo);
 assert.deepEqual(branches.map(p=>p.gateNo).sort((a,b)=>a-b),[1,3,4]);
 assert.equal(branches.find(p=>p.gateNo===1).floorId,'GF');
 for(const p of scene.chapters.flatMap(c=>c.paths))assert.ok(p.coordinates.every(c=>c.floorId===p.floorId));
 assert.equal(scene.illustrative,true);
 assert.equal(scene.verifiedRealRoute,false);
 const checkin=scene.chapters.find(c=>c.role==='checkin');
 assert.ok(checkin.polygons.length>0,'Check-in POIs without geometry still need a visible pulsing region');
});
test('full overview includes document-defined gates 45–49 without changing operational config',()=>{
 const before=JSON.stringify(config);
 const scene=buildAirportOverviewScene({mapData,config,selection:{journeyKind:'departure',trafficClass:'international'}});
 assert.ok(scene.chapters.flatMap(c=>c.paths).some(p=>p.gateNo===45));
 assert.equal(JSON.stringify(config),before);
});
test('empty map reports unavailable instead of a camera-only success',()=>{
 assert.throws(()=>buildAirportOverviewScene({mapData:{getByType:()=>[]},config,selection:{journeyKind:'departure',trafficClass:'domestic'}}),/bản đồ|tầng/i);
});

const mapAnchors=JSON.parse(readFileSync(new URL('./fixtures/airport-overview-map.json',import.meta.url)));
const fullConfig=JSON.parse(readFileSync(new URL('../src/config/airportOperations.json',import.meta.url)));
const realObjects=mapAnchors.rows.map(r=>({...r,center:r.coordinate,floor:{id:r.floorId},nodes:r.nodes?.map(coordinate=>({coordinate}))}));
const realMap={getByType:type=>type==='floor'?mapAnchors.floors:realObjects.filter(r=>r.type===type)};
const realLocations=Object.fromEntries(mapAnchors.rows.map(r=>[r.id,{names:{vn:r.name}}]));
const realScene=selection=>buildAirportOverviewScene({mapData:realMap,config:fullConfig,locations:realLocations,selection});
function inFrame(c,frame){
 const east=(c.longitude-frame.origin.longitude)*Math.PI/180*6371008.8*Math.cos(frame.origin.latitude*Math.PI/180);
 const north=(c.latitude-frame.origin.latitude)*Math.PI/180*6371008.8;
 return {x:east*Math.cos(frame.angle)+north*Math.sin(frame.angle),y:-east*Math.sin(frame.angle)+north*Math.cos(frame.angle)};
}
function assertOrthogonalRoute(path,frame,maxCorners=4){
 const points=path.coordinates.map(c=>inFrame(c,frame));let previousAxis=null,corners=0;
 for(let i=1;i<points.length;i++){
  const dx=points[i].x-points[i-1].x,dy=points[i].y-points[i-1].y;
  assert.ok(Math.hypot(dx,dy)>1e-6,'no zero-length segments');
  assert.ok(Math.min(Math.abs(dx),Math.abs(dy))<1e-6,'every segment follows the terminal basis');
  const axis=Math.abs(dx)>Math.abs(dy)?'x':'y';
  if(previousAxis&&axis!==previousAxis)corners++;
  previousAxis=axis;
 }
 assert.ok(corners<=maxCorners,`${corners} corners exceeds the schematic limit`);
}
test('actual T1 scenes expose one hall basis and use only orthogonal same-floor paths with few corners',()=>{
 const selections=[{journeyKind:'departure',trafficClass:'domestic'},{journeyKind:'departure',trafficClass:'international'},
  {journeyKind:'arrival',trafficClass:'domestic'},{journeyKind:'arrival',trafficClass:'international'},
  ...['II','DI','DD','ID'].map(transferKind=>({journeyKind:'transfer',transferKind})),
  {journeyKind:'transfer',transferKind:'ID',variant:'dedicated'}];
 const before=JSON.stringify(fullConfig);let commonFrame;
 for(const selection of selections){
  const s=realScene(selection);
  assert.ok(s.geometryFrame,'scene exposes the geometry basis to the 2D renderer');
  assert.ok(Math.abs(s.geometryFrame.angle-.63896)<.01,'basis follows the check-in hall, not the north wing');
  if(commonFrame)assert.deepEqual(s.geometryFrame,commonFrame);else commonFrame=s.geometryFrame;
  for(const chapter of s.chapters)for(const path of chapter.paths){
   assert.ok(path.coordinates.every(c=>c.floorId===chapter.floorId&&c.floorId===path.floorId));
   assertOrthogonalRoute(path,s.geometryFrame);
   for(const point of path.coordinates)assert.ok(chapter.focus.some(c=>c.latitude===point.latitude&&c.longitude===point.longitude&&c.floorId===point.floorId),'camera focus contains every path control point');
  }
 }
 assert.equal(JSON.stringify(fullConfig),before);
});
test('orthogonal actual-map fans preserve all 49 real gate endpoints and check-in hulls',()=>{
 const found=[];
 for(const trafficClass of ['domestic','international']){
  const scene=realScene({journeyKind:'departure',trafficClass});
  const paths=scene.chapters.flatMap(c=>c.paths).filter(p=>p.gateNo);
  assert.equal(paths.length,trafficClass==='domestic'?8:41);
  for(const path of paths){
   const gate=fullConfig.gates.find(g=>g.gateNo===path.gateNo),real=mapAnchors.rows.find(r=>r.id===gate.mappedinId).coordinate;
   assert.deepEqual(path.coordinates.at(-1),{latitude:real.latitude,longitude:real.longitude,floorId:gate.floorId});
   const a=inFrame(path.coordinates.at(-2),scene.geometryFrame),b=inFrame(path.coordinates.at(-1),scene.geometryFrame);
   assert.ok(Math.abs(a.x-b.x)<1e-6,'gate branch is perpendicular to the main hall');
   found.push(path.gateNo);
  }
  assert.equal(scene.chapters.find(c=>c.role==='checkin').polygons.length,trafficClass==='domestic'?2:8);
 }
 assert.deepEqual(found.sort((a,b)=>a-b),Array.from({length:49},(_,i)=>i+1));
});
