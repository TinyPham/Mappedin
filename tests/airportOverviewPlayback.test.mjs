import test from 'node:test';
import assert from 'node:assert/strict';
import {createAirportOverviewPlayback} from '../src/journeys/airportOverviewPlayback.js';

function harness(){
 let time=0,next=0;const callbacks=new Map(),paths=[],markers=[],shapes=[],floorCalls=[],states=[],listeners=new Set();
 const floors=[{id:'3F'},{id:'2F'}],coord=(latitude,longitude,floor)=>({latitude,longitude,floorId:floor.id});
 const view={currentFloor:floors[0],Camera:{center:coord(10,107,floors[0]),bearing:20,pitch:45,zoomLevel:17,animateTo:async()=>{}},
  createCoordinate:coord,setFloor:async id=>{floorCalls.push(id);view.currentFloor=floors.find(f=>f.id===id);},
  Paths:{add:(coords,options)=>{const p={id:'p'+paths.length,coords,options};paths.push(p);return p;},remove:p=>{paths.splice(paths.indexOf(p),1);}},
  Shapes:{add:(geometry,style,floor)=>{const shape={geometry,style,floor};shapes.push(shape);return shape;},remove:s=>{shapes.splice(shapes.indexOf(s),1);}},
  Markers:{add:(c,html)=>{const m={id:'m'+markers.length,coordinate:c,contentEl:{querySelector:()=>null}};markers.push(m);return m;},remove:m=>{markers.splice(markers.indexOf(m),1);},setPosition:(m,c)=>{m.coordinate=c;}},
  on:(event,handler)=>listeners.add({event,handler}),off:(event,handler)=>{for(const item of listeners)if(item.event===event&&item.handler===handler)listeners.delete(item);},
  getState:()=>({color:'#999999'}),updateState:(o,s)=>{states.push({o,s});}};
 const mapData={getByType:type=>type==='floor'?floors:[],getById:()=>undefined};
 const player=createAirportOverviewPlayback({mapView:view,mapData,requestFrame:cb=>{callbacks.set(++next,cb);return next;},cancelFrame:id=>callbacks.delete(id),now:()=>time});
 const tick=async delta=>{time+=delta;const cs=[...callbacks.values()];callbacks.clear();for(const cb of cs)cb(time);await Promise.resolve();await Promise.resolve();};
 return {player,tick,view,paths,markers,shapes,floorCalls,states,listeners,advance:delta=>{time+=delta;}};
}
const c=(x,floorId)=>({latitude:10+x/10000,longitude:107,floorId});
const scene={title:'Luồng đi',color:'#00bce8',chapters:[
 {floorId:'3F',caption:'Check-in',duration:1000,paths:[{floorId:'3F',coordinates:[c(0,'3F'),c(10,'3F')]}],highlights:[],focus:[c(0,'3F'),c(10,'3F')]},
 {floorId:'2F',caption:'Tỏa gate',duration:1000,paths:[{floorId:'2F',coordinates:[c(10,'2F'),c(20,'2F')]},{floorId:'2F',coordinates:[c(10,'2F'),c(30,'2F')]}],highlights:[],focus:[c(10,'2F'),c(30,'2F')]}
]};
test('one clock freezes progress during pause, speed applies on resume, and floor changes before fan draw',async()=>{
 const h=harness();await h.player.start(scene);await h.tick(250);
 h.player.togglePause();const before=h.player.getState();await h.tick(10000);
 assert.equal(h.player.getState().elapsed,before.elapsed);
 h.player.setSpeed(2);h.player.togglePause();await h.tick(100);await h.tick(400);
 await h.tick(20);
 for(let i=0;i<30&&h.player.getState().status==='transitioning';i++)await Promise.resolve();
 assert.ok(h.floorCalls.includes('2F'));
 assert.equal(h.player.getState().floorId,'2F');
 assert.ok(h.paths.filter(p=>p.coords[0].floorId==='2F').length===2);
 await h.player.stop();assert.equal(h.paths.length,0);assert.equal(h.markers.length,0);assert.equal(h.view.currentFloor.id,'3F');
});
test('rapid stop cancels a pending floor transition and removes only its own effects',async()=>{
 const h=harness();const other=h.view.Paths.add([c(0,'3F'),c(1,'3F')],{});
 await h.player.start(scene);await h.tick(1001);await h.player.stop();await h.tick(1000);
 assert.equal(h.player.getState().status,'stopped');
 assert.deepEqual(h.paths,[other]);assert.equal(h.view.currentFloor.id,'3F');
});
test('speed applies only to time after the change, even when no frame ran at the change',async()=>{
 const h=harness();await h.player.start(scene);h.advance(90);h.player.setSpeed(4);await h.tick(10);
 assert.equal(h.player.getState().elapsed,130);
});
test('pause during async camera preparation cannot draw the next chapter before resume',async()=>{
 const h=harness();await h.player.start(scene);
 let resolveCamera,started=false;
 h.view.Camera.animateTo=()=>{started=true;return new Promise(resolve=>{resolveCamera=resolve;});};
 await h.tick(1001);await Promise.resolve();await Promise.resolve();assert.equal(started,true);
 h.player.togglePause();const before=h.player.getState();resolveCamera();
 await Promise.resolve();await Promise.resolve();await Promise.resolve();
 assert.equal(h.player.getState().chapterIndex,before.chapterIndex);
 assert.equal(h.paths.filter(p=>p.coords[0].floorId==='2F').length,0);
 h.player.togglePause();await Promise.resolve();await Promise.resolve();await h.tick(1);
 assert.equal(h.paths.filter(p=>p.coords[0].floorId==='2F').length,2);
});
test('rejecting an old camera promise cannot cancel a newly selected scenario',async()=>{
 const h=harness();await h.player.start(scene);let rejectCamera;
 h.view.Camera.animateTo=()=>new Promise((_,reject)=>{rejectCamera=reject;});
 await h.tick(1001);await Promise.resolve();await Promise.resolve();
 h.view.Camera.animateTo=async()=>{};
 const next=h.player.start({...scene,title:'Luồng mới'});rejectCamera(new Error('old camera interrupted'));await next;
 assert.equal(h.player.getState().status,'playing');assert.equal(h.player.getState().title,'Luồng mới');
 assert.ok(h.paths.length);
});
test('view can change while a paused chapter awaits resume',async()=>{
 const h=harness();await h.player.start(scene);let resolveCamera;
 h.view.Camera.animateTo=()=>new Promise(resolve=>{resolveCamera=resolve;});
 await h.tick(1001);for(let i=0;i<12&&!resolveCamera;i++)await Promise.resolve();
 h.player.togglePause();h.view.Camera.animateTo=async()=>{};
 let changed=false;const viewChange=h.player.setView('2d').then(()=>{changed=true;});
 for(let i=0;i<30;i++)await Promise.resolve();
 assert.equal(changed,true);await viewChange;resolveCamera();await h.player.stop();
});
test('native arrowheads follow the path floor, freeze on pause and are cleaned on stop',async()=>{
 const h=harness();await h.player.start(scene);await h.tick(300);
 assert.ok(h.shapes.length>0);assert.ok(h.shapes.every(s=>s.floor.id==='3F'));
 h.player.togglePause();const geometry=JSON.stringify(h.shapes);await h.tick(1500);
 assert.equal(JSON.stringify(h.shapes),geometry);await h.player.stop();assert.equal(h.shapes.length,0);
});
test('overview starts in a flat 2D view with unsmoothed thin fallback lines',async()=>{
 const h=harness();await h.player.start(scene);
 assert.equal(h.player.getState().view,'2d');
 assert.equal(h.paths[0].options.displayArrowsOnPath,false);
 assert.equal(h.paths[0].options.smoothingCornerRadius,0);
 assert.ok(h.paths[0].options.width<=1.2);
 await h.player.stop();
});
test('pausing during a floor change prevents the next camera movement until resume',async()=>{
 const h=harness();await h.player.start(scene);
 let finishFloor,focuses=0;
 h.view.setFloor=id=>new Promise(resolve=>{finishFloor=()=>{h.view.currentFloor={id};resolve();};});
 h.view.Camera.animateTo=async()=>{focuses++;};
 await h.tick(1001);for(let i=0;i<20&&!finishFloor;i++)await Promise.resolve();
 assert.equal(typeof finishFloor,'function');h.player.togglePause();finishFloor();
 for(let i=0;i<20;i++)await Promise.resolve();
 assert.equal(focuses,0,'a paused transition must not start a new camera animation');
 h.player.togglePause();for(let i=0;i<20;i++)await Promise.resolve();
 assert.equal(focuses,1);
 h.view.setFloor=async id=>{h.view.currentFloor={id};};await h.player.stop();
});
test('disposing a controller releases its listeners and prevents restarting it',async()=>{
 const h=harness();await h.player.start(scene);assert.equal(h.listeners.size,2);
 assert.equal(typeof h.player.destroy,'function');await h.player.destroy();
 assert.equal(h.listeners.size,0);assert.equal(h.paths.length,0);assert.equal(h.shapes.length,0);
 await assert.rejects(h.player.start(scene),/disposed/i);
});
test('pause stops an in-flight owned camera animation and resume finishes the fit',async()=>{
 const h=harness();await h.player.start(scene);
 let finishCamera,cancelled=0,fits=0;
 h.view.Camera.animateTo=()=>{fits++;return fits===1?new Promise(resolve=>{finishCamera=resolve;}):Promise.resolve();};
 h.view.Camera.cancelAnimation=()=>{cancelled++;finishCamera();};
 await h.tick(1001);for(let i=0;i<20&&!finishCamera;i++)await Promise.resolve();
 h.player.togglePause();assert.equal(cancelled,1);
 for(let i=0;i<20;i++)await Promise.resolve();assert.equal(h.player.getState().status,'paused');
 h.player.togglePause();for(let i=0;i<30;i++)await Promise.resolve();
 assert.equal(fits,2);assert.equal(h.player.getState().status,'playing');await h.player.stop();
});
