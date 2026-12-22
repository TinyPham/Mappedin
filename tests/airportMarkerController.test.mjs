import test from 'node:test';
import assert from 'node:assert/strict';
import {createAirportMarkerController} from '../src/map/airportMarkerController.js';
import {GROUND_FLOOR_ID} from '../src/config/selectableFloors.js';

const point=(id,name,x=0,floorId='f')=>({id,name,coordinate:{latitude:10,longitude:107+x/109628,floorId}});

// Only browser/SDK boundaries are simulated; selection, clustering and reconciliation run unchanged.
function harness(t,objects,{zoom=17,floorId='f',locations={},markerStyles={}}={}){
 const listeners={},frames=new Map(),elements=new Map(),dialogs=[],selected=[],removed=[],markers=[];
 let sequence=0,frameSequence=0,adds=0,nameReads=0,labelClears=0;
 const saved=new Map(['document','getComputedStyle','requestAnimationFrame','cancelAnimationFrame'].map(key=>[key,Object.getOwnPropertyDescriptor(globalThis,key)]));
 t.after(()=>{for(const [key,descriptor] of saved){if(descriptor)Object.defineProperty(globalThis,key,descriptor);else delete globalThis[key];}});
 const element=tag=>({tag,children:[],append(child){this.children.push(child);},showModal(){this.open=true;},close(){this.open=false;},remove(){this.removed=true;}});
 globalThis.document={addEventListener:(type,fn)=>listeners[type]=fn,getElementById:id=>dialogs.find(d=>d.id===id&&!d.removed),querySelectorAll:()=>[...elements.values()],createElement:element,body:{append:d=>dialogs.push(d)}};
 globalThis.getComputedStyle=()=>({display:'flex',visibility:'visible',opacity:'1'});
 globalThis.requestAnimationFrame=fn=>{const id=++frameSequence;frames.set(id,fn);return id;};
 globalThis.cancelAnimationFrame=id=>frames.delete(id);
 const markerIdToObject=new Map();
 const mapView={currentFloor:{id:floorId},Camera:{zoomLevel:zoom},on:(type,fn)=>listeners[type]=fn,setFloor:async id=>{mapView.currentFloor={id};},Labels:{removeAll:()=>labelClears++},createCoordinate:(latitude,longitude)=>({latitude,longitude}),Markers:{
  add(coordinate,html,options){
   const marker={id:`marker-${++sequence}`,coordinate,html,options};adds++;markers.push(marker);
   const rect={x:0,y:0,width:24,height:24};
   const el={html,dataset:{airportKey:html.match(/data-airport-key="([^"]+)/)[1]},parentElement:null,querySelector:()=>({getBoundingClientRect:()=>rect}),getBoundingClientRect:()=>({...rect,width:200,height:44})};
   el.closest=()=>el;elements.set(marker.id,el);return marker;
  },
  remove(marker){removed.push(marker.id);elements.delete(marker.id);}
 }};
 const controller=createAirportMarkerController({mapView,objects,getLocations:()=>locations,getMarkerStyles:()=>markerStyles,getName:o=>{nameReads++;return o.name;},getImage:()=>'/wc.png',getGate:()=>null,overviewFloorId:'overview',markerIdToObject,onSelect:(obj,marker)=>selected.push({obj,marker})});
 const flush=()=>{const pending=[...frames.values()];frames.clear();for(const fn of pending)fn();};
 const camera=value=>{mapView.Camera.zoomLevel=value;listeners['camera-change']();};
 const click=(index=0)=>listeners.click({target:[...elements.values()][index],clientX:90,clientY:34,preventDefault(){},stopPropagation(){}});
 const clickSurface=()=>{
  const event={target:{closest:()=>null},prevented:false,stopped:false,preventDefault(){this.prevented=true;},stopPropagation(){this.stopped=true;}};
  listeners.click(event);return event;
 };
 return {controller,mapView,markerIdToObject,frames,dialogs,selected,removed,markers,camera,flush,click,clickSurface,markups:()=>[...elements.values()].map(e=>e.html),stats:()=>({adds,nameReads,labelClears})};
}

test('GF category pins stay visible up close and return to normal collision priority at distance', t=>{
 const floorId=GROUND_FLOOR_ID;
 const atm=point('atm','ATM',0,floorId);
 const h=harness(t,[atm],{floorId,zoom:21.5,locations:{atm:{subCategoryId:185,subCategoryIcon:'AirportService/atm.png'}}});
 h.controller.refresh();
 assert.match(h.markups()[0],/src="\/icon-category\/AirportService\/atm.png"/);
 assert.equal(h.markers[0].options.occlude,false);
 assert.equal(h.markers[0].options.rank,'high');
 assert.deepEqual(h.markers[0].options.placement,['center','top','bottom']);
 h.camera(18.5);h.flush();
 assert.equal(h.markers.at(-1).options.rank,'low');
 h.camera(19);h.flush();
 assert.equal(h.markers.at(-1).options.rank,'high');
 h.mapView.currentFloor={id:'f'};
 h.controller.refresh();
 assert.equal(h.controller.count(),0);
});

test('GF hall and service road use catalogue icons instead of photos',t=>{
 const floorId=GROUND_FLOOR_ID;
 const h=harness(t,[point('hall','Sảnh đến',0,floorId),point('road','Đường công vụ',50,floorId)],
   {floorId,zoom:21,locations:{hall:{AreaListID:99},road:{AreaListID:101}}});
 h.controller.refresh();
 const html=h.markups().join('');
 assert.match(html,/arrivalflightprocedures.png/);
 assert.match(html,/airportservice.png/);
});

test('opening a GF result keeps its exact icon visible until the panel closes', t=>{
 const floorId=GROUND_FLOOR_ID;
 const h=harness(t,[point('left','ATM',0,floorId),point('right','ATM',20,floorId)],{floorId,zoom:17});
 h.controller.refresh();
 h.controller.setFocusedId('right');
 assert.equal(h.controller.count(),1);
 assert.equal(h.markers.at(-1).options.rank,'always-visible');
 assert.equal(h.markerIdToObject.get(h.markers.at(-1).id).id,'right');
 h.camera(21.5); h.flush();
 const active=()=>h.markers.filter(m=>!h.removed.includes(m.id));
 assert.equal(active().filter(m=>m.options.rank==='always-visible').length,1);
 h.controller.setFocusedId(null);
 assert.ok(active().every(m=>m.options.rank==='high'));
});

test('unassigned GF connections use their own icons while an assigned escalator keeps its category', t=>{
 const floorId=GROUND_FLOOR_ID;
 const lift={...point('lift','P1A',0,floorId),type:'elevator'};
 const stairs={...point('stairs','ST-2F',50,floorId),type:'stairs'};
 const escalator={...point('esc','Escalator',100,floorId),type:'stairs'};
 const h=harness(t,[lift,stairs,escalator],{floorId,zoom:21.5,locations:{esc:{subCategoryId:62,subCategoryIcon:'Connection/escalator.png'}}});
 h.controller.refresh();
 const html=h.markups().join('');
 assert.match(html,/Connection\/elevator.png/);
 assert.match(html,/stairs.svg/);
 assert.match(html,/Connection\/escalator.png/);
 assert.doesNotMatch(html,/information.png|wc.png/);
});

test('raised icons use DOM clicks without leaving SDK hit boxes on the original map surfaces',t=>{
 const objects=[point('s_sbd','A1'),point('s_checkin','A5',30),point('s_sup','SUP Desk',60),point('s_wc','WC',90)];
 const locations=Object.fromEntries(objects.map((obj,i)=>[obj.id,{subCategoryId:[7951,88,7950,101][i]}]));
 const h=harness(t,objects,{zoom:21.5,locations});h.controller.refresh();
 for(const marker of h.markers)assert.equal(marker.options.interactive,false,'SDK wrapper must pass surface clicks through; visible children own DOM clicks');
 const surfaceClick=h.clickSurface();
 assert.equal(surfaceClick.prevented,false);assert.equal(surfaceClick.stopped,false);
 assert.equal(h.selected.length,0,'surface clicks continue to the SDK area handler');
 for(let i=0;i<objects.length;i++)h.click(i);
 assert.deepEqual(new Set(h.selected.map(item=>item.obj)),new Set(objects),'raised icons still select their real routing objects');
});

test('public and restricted icons stay visible throughout Transit zoom and leave with the layout',t=>{
 const floorId='m_ac310838cf2c457c';
 const objects=[point('s_f729abd4f5857e8d','Restricted area',0,floorId),point('s_18cb590899ba4338','公共区域',2,floorId),point('detail-poi','Check-in',0,'m_1523f7dcde647c40')];
 const locations={
  s_f729abd4f5857e8d:{uiImage:'/icon-category/airside.png',subCategoryIcon:'wrong-category.png'},
  s_18cb590899ba4338:{uiImage:'/icon-category/landside.png',image:'/expired-cdn.jpg'}
 };
 const h=harness(t,objects,{zoom:15.5,floorId,locations});h.controller.refresh();
 for(const zoom of [15.5,15.01,16.49,16.5,16.99]){
  h.camera(zoom);h.flush();
  assert.equal(h.controller.count(),2);
  const active=h.markers.filter(m=>!h.removed.includes(m.id));
  for(const marker of active){
   assert.equal(marker.options.rank,'always-visible');
   assert.equal(marker.options.occlude,false);
   assert.equal(marker.options.dynamicResize,false);
  }
  assert.ok(h.markups().some(html=>html.includes('src="/icon-category/airside.png"')));
  assert.ok(h.markups().some(html=>html.includes('src="/icon-category/landside.png"')));
 }
 h.mapView.currentFloor={id:'m_1523f7dcde647c40'};h.controller.refresh();
 assert.deepEqual([...h.markerIdToObject.values()].map(o=>o.id),['detail-poi']);
 assert.ok(h.markups().every(html=>!html.includes('airside.png')&&!html.includes('landside.png')));
 h.mapView.currentFloor={id:'overview'};h.controller.refresh();assert.equal(h.controller.count(),0);
});

test('Transit icons remain available without database metadata and are not clustered together',t=>{
 const floorId='m_e448414eab3177cc';
 const h=harness(t,[point('s_caf7bbbd1bd3d52b','Khu vực hạn chế',0,floorId),point('s_34851831bce291e0','Khu vực hạn chế',2,floorId),point('s_36edda6c5c8ca79f','Khu vực công cộng',4,floorId)],{zoom:15.01,floorId});
 h.controller.refresh();assert.equal(h.controller.count(),3);
 assert.equal(h.markups().filter(html=>html.includes('airside.png')).length,2);
 assert.equal(h.markups().filter(html=>html.includes('landside.png')).length,1);
});

test('clicking a representative selects its real central POI without opening any chooser',t=>{
 const objects=Array.from({length:5},(_,i)=>point(`security-${i}`,'Security',i*2));
 const h=harness(t,objects);h.controller.refresh();h.click();
 assert.equal(h.controller.count(),1);
 assert.equal(h.selected.length,1);
 assert.equal(h.selected[0].obj,objects[2]);
 assert.equal(h.selected[0].marker,null);
 assert.equal(h.dialogs.length,0);
 assert.equal([...h.markerIdToObject.values()][0],objects[2]);
});
test('area markers hide labels below 17 and switch presentation size at zoom 17 and 19',t=>{
 const h=harness(t,[point('a','Kiểm soát an ninh 1'),point('b','Kiểm soát an ninh 2',2)],{zoom:16.49});
 h.controller.refresh();
 for(const [zoom,zoomClass,expectLabel] of [[16.49,'airport-poi-zoom-far',false],[16.999,'airport-poi-zoom-far',false],[17,'airport-poi-zoom-medium',true],[18.5,'airport-poi-zoom-medium',true],[18.999,'airport-poi-zoom-medium',true],[19,'airport-poi-zoom-near',true],[21.5,'airport-poi-zoom-near',true],[16.999,'airport-poi-zoom-far',false]]){
  if(zoom!==h.mapView.Camera.zoomLevel){h.camera(zoom);h.flush();}
  const markups=h.markups();
  assert.ok(markups.length>=1);
  for(const html of markups){
   assert.equal(html.includes('airport-poi-label'),expectLabel,`unexpected label state at ${zoom}: ${html}`);
   assert.ok(html.includes(zoomClass),`missing ${zoomClass} at ${zoom}: ${html}`);
   assert.ok(html.includes('<img')&&html.includes('aria-label='),`missing accessible icon at ${zoom}`);
  }
 }
});

test('curbside and both access roads keep prominent icons and the garage marker uses its saved presentation anchor',t=>{
 const floorId='m_1523f7dcde647c40';
 const garage=point('s_561efa29d1fefb0c','Garage access road',0,floorId);
 const objects=[point('s_b3c516ed46579e74','Curbside',2,floorId),point('s_0bbbee1af4e9e795','Terminal access road',4,floorId),garage];
 const original=structuredClone(garage),anchor={latitude:10.772253420769129,longitude:107.04054476732475};
 const locations={s_b3c516ed46579e74:{uiImage:'/icon-category/AirportService/taxi-pickup-area.png'},s_0bbbee1af4e9e795:{uiImage:'/icon-category/Connection/entrance.png'},s_561efa29d1fefb0c:{uiImage:'/icon-category/AirportService/parking.png'}};
 const h=harness(t,objects,{zoom:16.9,floorId,locations,markerStyles:{s_561efa29d1fefb0c:{markerAnchor:anchor}}});h.controller.refresh();
 assert.equal(h.controller.count(),3);
 for(const marker of h.markers){assert.equal(marker.options.rank,'always-visible');assert.equal(marker.options.occlude,false);assert.equal(marker.options.dynamicResize,false);assert.ok(!marker.html.includes('airport-poi-label'));assert.ok(marker.html.includes('airport-poi-zoom-far'));}
 const parkingMarker=h.markers.find(m=>m.html.includes('data-airport-key="s_561efa29d1fefb0c:'));
 assert.deepEqual(parkingMarker.coordinate,anchor);
 assert.ok(parkingMarker.html.includes('src="/icon-category/AirportService/parking.png"'));
 assert.deepEqual(garage,original,'Routing object and real SDK anchor must remain unchanged');
 h.camera(17);h.flush();assert.equal(h.controller.count(),3);assert.ok(h.markups().every(html=>html.includes('airport-poi-label')));
 h.click(2);assert.ok(objects.includes(h.selected[0].obj),'Selection must use a real source POI');
 h.mapView.currentFloor={id:'overview'};h.controller.refresh();assert.equal(h.controller.count(),0);
});

test('camera changes coalesce into one frame and replace presentation only when the zoom size band changes',t=>{
 const h=harness(t,[point('a','Shop')]);h.controller.refresh();const reads=h.stats().nameReads;
 h.camera(18);h.camera(19);h.camera(20);
 assert.equal(h.frames.size,1);assert.equal(h.stats().adds,1);
 h.flush();assert.equal(h.stats().nameReads,reads);assert.equal(h.stats().adds,2);assert.equal(h.removed.length,1);
 assert.ok(h.markups()[0].includes('airport-poi-zoom-near'));
});

test('saturated zoom does not schedule work or replace marker identities',t=>{
 const h=harness(t,[point('a','Shop')],{zoom:21.5});h.controller.refresh();
 const before=h.stats();h.camera(22);h.camera(24);h.camera(30);
 assert.equal(h.frames.size,0);assert.deepEqual(h.stats(),before);assert.equal(h.removed.length,0);
});

test('click and same-bucket zoom updates never open a member chooser',t=>{
 const h=harness(t,[point('a','WC'),point('b','WC',2)]);h.controller.refresh();h.click();
 assert.equal(h.selected.length,1);assert.equal(h.dialogs.length,0);
 h.camera(17.5);h.flush();assert.equal(h.dialogs.length,0);assert.equal(h.stats().adds,1);
});

test('explicit refresh replaces only changed presentation signatures and preserves other marker IDs',t=>{
 const objects=[point('a','Shop'),point('b','WC',1000)];const h=harness(t,objects);h.controller.refresh();
 const ids=[...h.markerIdToObject.keys()];objects[0].name='Translated shop';h.controller.refresh();
 assert.equal(h.stats().adds,3);assert.deepEqual(h.removed,[ids[0]]);assert.equal(h.markerIdToObject.get(ids[1]),objects[1]);
 h.controller.refresh();assert.equal(h.stats().adds,3);assert.equal(h.removed.length,1);
});

test('split groups reconcile without replacing unrelated facilities or opening a chooser',t=>{
 const h=harness(t,[point('a','WC'),point('b','WC',10),point('shop','Shop',1000)]);h.controller.refresh();
 h.click();
 h.camera(21.5);h.flush();assert.equal(h.controller.count(),3);assert.ok([...h.markerIdToObject.values()].some(obj=>obj.id==='shop'));assert.equal(h.dialogs.length,0);
 assert.ok(h.markups().every(html=>html.includes('airport-poi-zoom-near')));
});

test('clear cancels pending work and removes ownership without a chooser',t=>{
 const h=harness(t,[point('a','WC'),point('b','WC',2)]);h.controller.refresh();h.click();h.camera(18);
 h.controller.clear();h.flush();assert.equal(h.frames.size,0);assert.equal(h.controller.count(),0);assert.equal(h.markerIdToObject.size,0);assert.equal(h.dialogs.length,0);
});

test('colocated individual POIs are independently selectable without any picker',t=>{
 const objects=[point('a','Security A'),point('b','Security B')];
 const h=harness(t,objects,{zoom:21.5});h.controller.refresh();
 assert.equal(h.controller.count(),2);
 h.click(0);h.click(1);
 assert.deepEqual(h.selected.map(s=>s.obj.id),['a','b']);
 assert.equal(h.dialogs.length,0);
});

test('pending camera work uses the current native floor and Overview stays empty',t=>{
 const h=harness(t,[point('a','Shop'),point('b','Shop',0,'g')]);h.controller.refresh();h.camera(18);
 h.mapView.currentFloor={id:'g'};h.flush();assert.equal(h.controller.count(),1);assert.deepEqual([...h.markerIdToObject.values()].map(o=>o.id),['b']);
 h.mapView.currentFloor={id:'overview'};h.camera(19);h.flush();assert.equal(h.controller.count(),0);assert.equal(h.markerIdToObject.size,0);
});

test('floor 3 keeps the central security marker and hides the redundant international checkpoint at all zoom levels',t=>{
 const floorId='m_1523f7dcde647c40';
 const securityObjects=Array.from({length:11},(_,i)=>point(`o_security_${i}`,'Kiểm tra an ninh (Quốc tế)',i*2,floorId));
 const checkpoint=point('s_3fd83e4a0232f46d','Điểm kiểm tra an ninh soi chiếu quốc tế',40,floorId);
 const originalCheckpoint=structuredClone(checkpoint);
 const locations=Object.fromEntries([
  ...securityObjects.map(obj=>[obj.id,{subCategoryId:135}]),
  [checkpoint.id,{subCategoryId:135}]
 ]);
 const h=harness(t,[...securityObjects,checkpoint],{zoom:21.5,floorId,locations});
 h.controller.refresh();
 assert.equal(h.controller.count(),1);
 assert.ok(h.markups().some(html=>html.includes('data-member-count="11"')));
 for(const zoom of [16.5,17,19,21.5]){
  h.camera(zoom);h.flush();
  assert.equal(h.controller.count(),1);
  assert.ok(h.markups().every(html=>!html.includes(checkpoint.id)&&!html.includes(checkpoint.name)));
 }
 assert.deepEqual(checkpoint,originalCheckpoint,'hidden presentation preserves source and routing data');
 const groupedMarker=h.markers.find(marker=>marker.html.includes('data-member-count="11"'));
 assert.equal(groupedMarker.coordinate.longitude,securityObjects[5].coordinate.longitude);
});
