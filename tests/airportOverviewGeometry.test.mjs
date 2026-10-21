import test from 'node:test';
import assert from 'node:assert/strict';

// A missing module reports a behavior failure during the initial TDD run.
const geometry=await import('../src/journeys/airportOverviewGeometry.js').catch(()=>({}));
const frame={origin:{latitude:10.77,longitude:107.04},angle:.64};
const point=(x,y,floorId='2F')=>{
 const east=x*Math.cos(frame.angle)-y*Math.sin(frame.angle),north=x*Math.sin(frame.angle)+y*Math.cos(frame.angle);
 return {latitude:frame.origin.latitude+north/6371008.8*180/Math.PI,
  longitude:frame.origin.longitude+east/(6371008.8*Math.cos(frame.origin.latitude*Math.PI/180))*180/Math.PI,floorId};
};
function inspect(route,maxCorners){
 const points=route.map(c=>geometry.toOverviewMeters(c,frame));let axis=null,corners=0;
 for(let i=1;i<points.length;i++){
  const dx=points[i].x-points[i-1].x,dy=points[i].y-points[i-1].y;
  assert.ok(Math.hypot(dx,dy)>1e-6);
  assert.ok(Math.min(Math.abs(dx),Math.abs(dy))<1e-6);
  const next=Math.abs(dx)>Math.abs(dy)?'x':'y';if(axis&&axis!==next)corners++;axis=next;
 }
 assert.ok(corners<=maxCorners);
}
test('metric frame inference follows the hall and round-trips coordinates',()=>{
 assert.equal(typeof geometry.createOverviewGeometryFrame,'function');
 const hallPoints=[point(-210,-12),point(-100,6),point(100,6),point(210,-12)];
 const inferred=geometry.createOverviewGeometryFrame({hallPoints,gatePoints:[point(0,600),point(0,300)]});
 // Inference recentres the tangent plane; its cosine scale changes slightly with latitude.
 assert.ok(Math.abs(inferred.angle-frame.angle)<1e-6);
 const endpoint=point(431,225);
 const restored=geometry.fromOverviewMeters(geometry.toOverviewMeters(endpoint,inferred),inferred,endpoint.floorId);
 assert.ok(Math.abs(restored.latitude-endpoint.latitude)<1e-12&&Math.abs(restored.longitude-endpoint.longitude)<1e-12);
});
test('region links keep real endpoints, remove unnecessary turns and reject floor mixing',()=>{
 assert.equal(typeof geometry.orthogonalOverviewPath,'function');
 for(const end of [point(120,70),point(120,0),point(0,70),point(120,.2)]){
  const start=point(0,0),route=geometry.orthogonalOverviewPath(start,end,frame);
  assert.deepEqual(route[0],start);assert.deepEqual(route.at(-1),end);inspect(route,2);
 }
 assert.throws(()=>geometry.orthogonalOverviewPath(point(0,0),point(10,10,'GF'),frame),/floor/i);
});
test('terminal fans share exact split trunk segments across wings with at most four corners',()=>{
 assert.equal(typeof geometry.buildOrthogonalOverviewFan,'function');
 const start=point(-30,65),targets=[point(-180,100),point(-340,90),point(-430,180),point(-580,250),
  point(180,100),point(340,90),point(430,180),point(580,250),point(-17,300),point(17,400),point(-17,550)];
 const routes=geometry.buildOrthogonalOverviewFan(start,targets,frame,{layoutPoints:targets});
 assert.equal(routes.length,targets.length);
 routes.forEach((route,i)=>{assert.deepEqual(route[0],start);assert.deepEqual(route.at(-1),targets[i]);inspect(route,4)});
 for(const route of routes){
  const a=geometry.toOverviewMeters(route.at(-2),frame),b=geometry.toOverviewMeters(route.at(-1),frame);
  assert.ok(Math.abs(a.x-b.x)<1e-6,'the gate leaf is perpendicular to the hall');
 }
 const segments=route=>route.slice(1).map((c,i)=>JSON.stringify([route[i],c]));
 for(const [a,b] of [[2,3],[6,7],[8,10]]){
  assert.ok(segments(routes[a]).filter(s=>segments(routes[b]).includes(s)).length>=2,'neighbor gates share exactly identical trunk segments and junctions');
 }
 // Collinear partial overlaps must have identical segment boundaries for renderer deduplication.
 const all=routes.flatMap(route=>route.slice(1).map((c,i)=>[route[i],c].map(p=>geometry.toOverviewMeters(p,frame))));
 for(let i=0;i<all.length;i++)for(let j=i+1;j<all.length;j++){
  const [a,b]=all[i],[c,d]=all[j],horizontal=Math.abs(a.y-b.y)<1e-6;
  if(horizontal!== (Math.abs(c.y-d.y)<1e-6))continue;
  const cross=horizontal?'y':'x',along=horizontal?'x':'y';if(Math.abs(a[cross]-c[cross])>1e-6)continue;
  const low=Math.max(Math.min(a[along],b[along]),Math.min(c[along],d[along]));
  const high=Math.min(Math.max(a[along],b[along]),Math.max(c[along],d[along]));
  if(high-low>1e-6){assert.ok(Math.abs(Math.min(a[along],b[along])-Math.min(c[along],d[along]))<1e-6);assert.ok(Math.abs(Math.max(a[along],b[along])-Math.max(c[along],d[along]))<1e-6)}
 }
});
test('a hall fan uses one trunk rather than nearly parallel island routes',()=>{
 assert.equal(typeof geometry.buildOrthogonalOverviewFan,'function');
 const start=point(0,4),targets=[point(-150,-5),point(-70,6),point(70,6),point(150,-5)];
 const routes=geometry.buildOrthogonalOverviewFan(start,targets,frame,{mode:'hall'});
 routes.forEach((route,i)=>{inspect(route,2);assert.deepEqual(route.at(-1),targets[i]);assert.deepEqual(route[1],routes[0][1])});
});
test('gate rail levels keep a visible perpendicular leaf even when gates line up exactly',()=>{
 const start=point(-30,65),targets=[point(-180,100),point(-340,100),point(-430,220),point(-580,220)];
 const routes=geometry.buildOrthogonalOverviewFan(start,targets,frame);
 for(const route of routes){
  inspect(route,4);
  const a=geometry.toOverviewMeters(route.at(-2),frame),b=geometry.toOverviewMeters(route.at(-1),frame);
  assert.ok(Math.abs(a.x-b.x)<1e-6);
  assert.ok(Math.abs(a.y-b.y)>=8-1e-6,'gate leaves do not collapse into tiny corners');
 }
});
