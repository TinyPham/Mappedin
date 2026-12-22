import { GROUND_FLOOR_ID } from '../config/selectableFloors.js';
import {resolveAirportOverview} from './airportOverviewScenarios.js';
import {createOverviewGeometryFrame,orthogonalOverviewPath,buildOrthogonalOverviewFan} from './airportOverviewGeometry.js';

const TYPES=['space','area','object','point-of-interest','door'];
const DEFAULT_FLOORS={GF:GROUND_FLOOR_ID,'1F':'m_41a38d6d0411d397','2F':'m_d4b5674c0b15e099','3F':'m_1523f7dcde647c40'};
const lerp=(a,b,t,floorId=a.floorId)=>({latitude:a.latitude+(b.latitude-a.latitude)*t,longitude:a.longitude+(b.longitude-a.longitude)*t,floorId});
const distance=(a,b)=>Math.hypot((a.latitude-b.latitude)*111320,(a.longitude-b.longitude)*109200);
const mean=(coords,floorId)=>coords.length?{latitude:coords.reduce((s,c)=>s+c.latitude,0)/coords.length,longitude:coords.reduce((s,c)=>s+c.longitude,0)/coords.length,floorId:floorId||coords[0].floorId}:null;
function coordinate(object,floorId){
 const c=object?.center||object?.coordinate||object?.anchor;
 if(!c||!Number.isFinite(c.latitude)||!Number.isFinite(c.longitude))return null;
 return {latitude:c.latitude,longitude:c.longitude,floorId:floorId||c.floorId||c.floor?.id||object.floor?.id};
}
function polygonPoint(zone){
 const g=zone.geometry?.geometry||zone.geometry,ring=g?.type==='Polygon'?g.coordinates?.[0]:g?.coordinates?.[0]?.[0];
 return Array.isArray(ring)?mean(ring.map(p=>({longitude:p[0],latitude:p[1],floorId:zone.floorId})),zone.floorId):null;
}
const get=(data,type)=>{try{return data.getByType(type)||[];}catch{return [];}};
function regionHull(points){
 const padding=2.5;
 const all=points.flatMap(c=>[[-1,-1],[-1,1],[1,-1],[1,1]].map(([x,y])=>[c.longitude+x*padding/109200,c.latitude+y*padding/111320])).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
 const turn=(a,b,c)=>(b[0]-a[0])*(c[1]-a[1])-(b[1]-a[1])*(c[0]-a[0]);
 const half=ps=>{const h=[];for(const p of ps){while(h.length>=2&&turn(h.at(-2),h.at(-1),p)<=0)h.pop();h.push(p);}return h;};
 const ring=[...half(all).slice(0,-1),...half([...all].reverse()).slice(0,-1)];
 return ring.length>=3?{type:'Polygon',coordinates:[[...ring,ring[0]]]}:null;
}

export function buildAirportOverviewScene({mapData,config={},selection={},locations={}}){
 const scenario=resolveAirportOverview(selection),floors=get(mapData,'floor');
 const floorIds=Object.fromEntries(Object.entries(DEFAULT_FLOORS).map(([level,id])=>[level,floors.find(f=>f.id===id)?.id||floors.find(f=>f.name===level)?.id]));
 if(scenario.regions.some(r=>!floorIds[r.level]))throw new Error('Thiếu tầng cần thiết trên bản đồ mô phỏng');
 const objects=TYPES.flatMap(t=>get(mapData,t)),byId=new Map(objects.map(o=>[o.id,o]));
 const positioned=objects.map(o=>({object:o,point:coordinate(o),name:locations[o.id]?.names?.vn||o.name||''})).filter(o=>o.point);
 const pointOf=(id,fallbackFloor)=>coordinate(byId.get(id),fallbackFloor);
 const named=(pattern,level)=>positioned.filter(o=>o.point.floorId===floorIds[level]&&pattern.test(o.name));
 const counterEntries=(config.counters||[]).filter(c=>c.counterNo==null);
 const counters=traffic=>counterEntries.filter(c=>c.trafficClass===traffic).map(c=>({id:c.mappedinId,point:pointOf(c.mappedinId)})).filter(c=>c.point);
 const gates=(config.gates||[]).map(g=>({...g,trafficClass:g.trafficClass||(g.gateNo>=9&&g.gateNo<=49?'international':null),point:pointOf(g.mappedinId,g.floorId)})).filter(g=>g.point&&floors.some(f=>f.id===g.point.floorId));
 const geometryFrame=createOverviewGeometryFrame({
  hallPoints:counterEntries.map(c=>pointOf(c.mappedinId)).filter(c=>c?.floorId===floorIds['3F']),
  baselinePoints:gates.filter(g=>g.trafficClass==='domestic'&&g.point.floorId===floorIds['2F']).map(g=>g.point),
  gatePoints:gates.map(g=>g.point),fallbackPoints:positioned.map(p=>p.point),
 });
 const layoutPoints=gates.map(g=>g.point);
 const path=(from,to)=>({floorId:from.floorId,coordinates:orthogonalOverviewPath(from,to,geometryFrame)});
 const fan=(from,targets,mode='terminal')=>buildOrthogonalOverviewFan(from,targets,geometryFrame,{layoutPoints,mode});
 const zones=role=>(config.zones||[]).filter(z=>z.role===role).map(z=>({id:z.id,point:pointOf(z.id,z.floorId)||polygonPoint(z)})).filter(z=>z.point);
 const centerFallback=level=>mean(positioned.filter(p=>p.point.floorId===floorIds[level]).map(p=>p.point),floorIds[level]);
 const security=traffic=>{
  const s=zones(traffic==='domestic'?'domestic-security':'international-security');
  return {point:mean(s.map(p=>p.point),floorIds['3F']),objects:s.map(p=>p.id)};
 };
 const checkin=traffic=>{const cs=counters(traffic);return {point:mean(cs.map(c=>c.point),floorIds['3F']),objects:cs.map(c=>c.id)};};
 const connection=(fromLevel,toLevel,nearPoint)=>{
  const from=floorIds[fromLevel],to=floorIds[toLevel];
  const choices=get(mapData,'connection').map(c=>{
   const ns=(c.nodes||[]).map(n=>coordinate(n)).filter(Boolean);
   return {from:ns.find(n=>n.floorId===from),to:ns.find(n=>n.floorId===to),name:c.name||'',id:c.id};
  }).filter(c=>c.from&&c.to);
  choices.sort((a,b)=>distance(a.from,nearPoint)-distance(b.from,nearPoint));
  return choices.find(c=>/cuốn|escalator/i.test(c.name))||choices[0]||null;
 };
 const resolve=r=>{
  const {role,level,traffic}=r,floorId=floorIds[level];let point,ids=[];
  const cs=checkin(traffic),sec=security(traffic);
  if(role==='checkin')return cs;
  if(role==='security')return sec;
  if(role==='emigration'||role==='immigration'||role==='customs'){
   const group=zones(role==='customs'?'arrival-customs':role);point=mean(group.map(o=>o.point),floorId);ids=group.map(o=>o.id);
  }else if(role==='departure-hall'){
   const entries=named(/sảnh.*đi|departure.hall|sảnh.*thủ tục|sảnh.*khởi hành/,level);
   point=mean(entries.map(e=>e.point),floorId);
   if(!point&&cs.point&&sec.point)point=lerp(sec.point,cs.point,1.6,floorId);
  }else if(role==='baggage'){
   const belts=(config.belts||[]).filter(b=>b.trafficClass===traffic).map(b=>({id:b.mappedinId,point:pointOf(b.mappedinId)})).filter(b=>b.point?.floorId===floorId);
   point=mean(belts.map(b=>b.point),floorId);ids=belts.map(b=>b.id);
  }else if(role==='transfer'){
   const group=named(/nối chuyến quốc tế.*quốc tế|international.*international.*transfer/i,level);
   point=mean(group.map(g=>g.point),floorId);ids=group.map(g=>g.object.id);
  }else if(role==='airside'){
   const conn=connection('3F','2F',sec.point||cs.point||centerFallback('3F'));
   point=conn?.to;
   const lounges=named(traffic==='domestic'?/phòng chờ.*(quốc nội|nội địa)|domestic.*lounge/:/phòng chờ.*quốc tế|international.*lounge/,level);
   ids=lounges.map(p=>p.object.id);
   if(!point)point=mean(gates.filter(g=>g.trafficClass===traffic&&g.point.floorId===floorId).map(g=>g.point),floorId);
  }else if(role==='public'){
   const exits=named(/cửa ra sảnh công cộng|exit.to.public/i,level);
   point=mean(exits.map(e=>e.point),floorId);ids=exits.map(e=>e.object.id);
  }else if(role==='exit'){
   const exits=named(/sảnh đến|arrival.hall/i,level);point=mean(exits.map(e=>e.point),floorId);ids=exits.map(e=>e.object.id);
  }else if(role==='arrival-gallery'){
   const inward=gates.filter(g=>g.trafficClass===traffic&&g.point.floorId===floorIds['2F']);
   point=mean(inward.map(g=>g.point),floorId);
   // The arrival gallery is on 1F even when the gate's departure door is on 2F.
  }else if(role==='health'){
   const immigration=zones('immigration'),transfer=named(/nối chuyến quốc tế.*quốc tế/i,'1F');
   const center=mean(immigration.map(p=>p.point),floorId),gallery=mean(gates.filter(g=>g.trafficClass==='international').map(g=>g.point),floorId);
   point=center&&gallery?lerp(gallery,center,.78,floorId):mean(transfer.map(p=>p.point),floorId);
  }else if(role==='dedicated-immigration'){
   const fullInternational=resolve({role:'airside',level:'2F',traffic:'international'}).point;
   const fullDomestic=resolve({role:'airside',level:'2F',traffic:'domestic'}).point;
   point=fullInternational&&fullDomestic?lerp(fullDomestic,fullInternational,.25,floorId):fullDomestic;
  }
  return {point:point||centerFallback(level),objects:ids};
 };
 const color=scenario.targetTraffic==='domestic'?'#1d5dff':'#00bce8',chapters=[];
 let previous=null;
 for(const r of scenario.regions){
  const anchor=resolve(r);if(!anchor.point)throw new Error(`Thiếu vị trí bản đồ cho ${r.caption}`);
  const chapter={floorId:floorIds[r.level],caption:r.caption,captionPoint:anchor.point,duration:4200,paths:[],polygons:[],highlights:anchor.objects||[],focus:[],role:r.role};
  let from=previous?.point;
  if(from&&from.floorId!==anchor.point.floorId){
   const fromLevel=Object.keys(floorIds).find(k=>floorIds[k]===from.floorId);
   const conn=connection(fromLevel,r.level,from);
   if(conn){
    const last=chapters.at(-1);last.paths.push(path(from,conn.from));last.focus.push(conn.from);
    from=conn.to;
   }else from={...from,floorId:anchor.point.floorId};
   chapter.transition=true;
  }
  if(from&&distance(from,anchor.point)>1)chapter.paths.push(path(from,anchor.point));
  chapter.focus=[...(from?[from]:[]),anchor.point];
  if(!previous&&r.role==='departure-hall'){
   const entries=named(/cửa ra vào sảnh D|hall.entrance.door.D/i,'3F');
   entries.sort((a,b)=>distance(a.point,anchor.point)-distance(b.point,anchor.point));
   if(entries[0]){chapter.paths.push(path(entries[0].point,anchor.point));chapter.focus.unshift(entries[0].point);}
   chapter.duration=1800;
  }
  if(r.role==='arrival-gallery'){
   const origins=gates.filter(g=>g.trafficClass===r.traffic&&g.point.floorId===floorIds['2F']);
   // Multiple inward arrows show the incoming stream, not one selected flight.
   const selected=origins.filter((_,i)=>i%Math.max(1,Math.floor(origins.length/5))===0).slice(0,6);
   const incoming=selected.map(g=>({...g.point,floorId:chapter.floorId}));
   chapter.paths.push(...fan(anchor.point,incoming).map(coordinates=>({coordinates:[...coordinates].reverse(),floorId:chapter.floorId})));
   chapter.focus.push(...selected.map(g=>({...g.point,floorId:chapter.floorId})));
  }
  if(r.role==='checkin'){
   const islands=counters(r.traffic).filter(c=>distance(c.point,anchor.point)>2);
   chapter.paths.push(...fan(anchor.point,islands.map(c=>c.point),'hall').map(coordinates=>({coordinates,floorId:chapter.floorId})));
   const groups=new Map();
   for(const counter of config.counters||[]){
    if(counter.trafficClass!==r.traffic)continue;
    const point=pointOf(counter.mappedinId);if(point?.floorId!==chapter.floorId)continue;
    if(!groups.has(counter.island))groups.set(counter.island,[]);groups.get(counter.island).push(point);
   }
   chapter.polygons=[...groups.values()].map(regionHull).filter(Boolean);
  }
  chapters.push(chapter);previous={...anchor,region:r};
 }
 if(scenario.branchToGates){
  const targets=gates.filter(g=>g.trafficClass===scenario.targetTraffic);
  for(const level of ['2F','1F','GF']){
   const floorId=floorIds[level],group=targets.filter(g=>g.point.floorId===floorId);if(!group.length)continue;
   const air=resolve({role:'airside',level:'2F',traffic:scenario.targetTraffic}).point;
   const start={...air,floorId},routes=fan(start,group.map(g=>g.point));
   const paths=group.map((g,i)=>({floorId,gateNo:g.gateNo,coordinates:routes[i]}));
   chapters.push({floorId,caption:`${level==='GF'?'Gate xe buýt · Tầng trệt':`Tỏa ra ${group.length} gate · Tầng ${level==='2F'?'2':'1'}`}`,duration:7000,paths,highlights:[],focus:[...paths.flatMap(p=>p.coordinates),start,...group.map(g=>g.point)],role:'gate-fan',transition:level!=='2F'});
  }
  const mainFan=chapters.find(c=>c.role==='gate-fan'&&c.floorId===floorIds['2F']);
  if(mainFan&&chapters.at(-1)!==mainFan)chapters.push({...mainFan,paths:[],highlights:[],caption:'Tổng quan các nhánh ra gate · Tầng 2',duration:2800,role:'overview'});
 }else{
  const last=chapters.at(-1),hall=resolve({role:'public',level:'1F',traffic:scenario.targetTraffic}).point;
  const exits=named(/cửa ra sảnh công cộng|exit.to.public/i,'1F');
  if(exits.length)chapters.splice(chapters.length-1,0,{floorId:floorIds['1F'],caption:'Tỏa ra sảnh đến và cầu sang nhà xe',duration:5500,paths:fan(hall,exits.map(e=>e.point),'hall').map(coordinates=>({floorId:floorIds['1F'],coordinates})),highlights:[],focus:[hall,...exits.map(e=>e.point)],role:'exit-fan'});
  const start=last.focus.at(-1),publicDoors=named(/cửa ra vào sảnh A|hall.entrance.door.A/i,'GF');
  if(start)last.paths.push(...fan(start,publicDoors.map(e=>e.point),'hall').map(coordinates=>({floorId:last.floorId,coordinates})));
 }
 // Fit the full schematic, including its orthogonal elbows and the check-in regions.
 for(const chapter of chapters){
  const controls=chapter.paths.flatMap(p=>p.coordinates);
  const hullPoints=(chapter.polygons||[]).flatMap(p=>p.coordinates[0].map(([longitude,latitude])=>({latitude,longitude,floorId:chapter.floorId})));
  const seen=new Set();
  chapter.focus=[...controls,...hullPoints,...chapter.focus].filter(c=>{
   const key=`${c.floorId}:${c.latitude}:${c.longitude}`;if(seen.has(key))return false;seen.add(key);return true;
  });
 }
 if(!chapters.some(c=>c.paths.length))throw new Error('Chưa có đủ vị trí để vẽ luồng trên bản đồ');
 return {...scenario,color,chapters,floorIds,geometryFrame};
}
