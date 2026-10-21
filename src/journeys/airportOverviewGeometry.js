const EARTH_RADIUS=6371008.8;
const RAD=Math.PI/180;
const EPSILON=1e-6; // Metres: numerical noise, never a visual snapping tolerance.
const BRANCH_LENGTH=8;
const valid=c=>c&&Number.isFinite(c.latitude)&&Number.isFinite(c.longitude);
const median=values=>{
 const sorted=[...values].sort((a,b)=>a-b),middle=Math.floor(sorted.length/2);
 return sorted.length?(sorted[middle]+sorted[Math.max(0,middle-(sorted.length%2===0?1:0))])/2:0;
};
function railLevel(values,preferred,minimum=-Infinity){
 const sorted=[...values].sort((a,b)=>a-b);if(!sorted.length)return Math.max(preferred,minimum);
 const candidates=[sorted[0]-BRANCH_LENGTH,sorted.at(-1)+BRANCH_LENGTH];
 for(let i=1;i<sorted.length;i++)if(sorted[i]-sorted[i-1]>=BRANCH_LENGTH*2)candidates.push((sorted[i]+sorted[i-1])/2);
 return candidates.filter(y=>y>=minimum).sort((a,b)=>Math.abs(a-preferred)-Math.abs(b-preferred))[0]??Math.max(minimum,sorted.at(-1)+BRANCH_LENGTH);
}

/** Angle is counterclockwise from metric east toward north. Shared by every floor. */
export function createOverviewGeometryFrame({hallPoints=[],baselinePoints=[],gatePoints=[],fallbackPoints=[]}={}){
 const groups=[hallPoints,baselinePoints,gatePoints,fallbackPoints].map(group=>group.filter(valid));
 const originPoints=groups.find(group=>group.length)||[{latitude:0,longitude:0}];
 const origin={latitude:originPoints.reduce((sum,c)=>sum+c.latitude,0)/originPoints.length,
  longitude:originPoints.reduce((sum,c)=>sum+c.longitude,0)/originPoints.length};
 const frame={origin,angle:0};
 for(const group of groups){
  if(group.length<2)continue;
  const points=group.map(c=>toOverviewMeters(c,frame));
  const cx=points.reduce((sum,p)=>sum+p.x,0)/points.length,cy=points.reduce((sum,p)=>sum+p.y,0)/points.length;
  let xx=0,yy=0,xy=0;
  for(const p of points){const x=p.x-cx,y=p.y-cy;xx+=x*x;yy+=y*y;xy+=x*y;}
  if(xx+yy<EPSILON)continue;
  frame.angle=.5*Math.atan2(2*xy,xx-yy);break;
 }
 return frame;
}

export function toOverviewMeters(coordinate,frame){
 const east=(coordinate.longitude-frame.origin.longitude)*RAD*EARTH_RADIUS*Math.cos(frame.origin.latitude*RAD);
 const north=(coordinate.latitude-frame.origin.latitude)*RAD*EARTH_RADIUS;
 return {x:east*Math.cos(frame.angle)+north*Math.sin(frame.angle),y:-east*Math.sin(frame.angle)+north*Math.cos(frame.angle)};
}

export function fromOverviewMeters(point,frame,floorId){
 const east=point.x*Math.cos(frame.angle)-point.y*Math.sin(frame.angle),north=point.x*Math.sin(frame.angle)+point.y*Math.cos(frame.angle);
 return {latitude:frame.origin.latitude+north/EARTH_RADIUS/RAD,
  longitude:frame.origin.longitude+east/(EARTH_RADIUS*Math.cos(frame.origin.latitude*RAD))/RAD,floorId};
}

function compact(points){
 const result=[];
 for(const p of points){
  const previous=result.at(-1);if(previous&&Math.hypot(p.x-previous.x,p.y-previous.y)<EPSILON)continue;
  while(result.length>=2){
   const a=result.at(-2),b=result.at(-1);
   const horizontal=Math.abs(a.y-b.y)<EPSILON&&Math.abs(b.y-p.y)<EPSILON;
   const vertical=Math.abs(a.x-b.x)<EPSILON&&Math.abs(b.x-p.x)<EPSILON;
   // Also remove a retraced collinear section: it adds no schematic connection.
   if(!horizontal&&!vertical)break;
   result.pop();
  }
  result.push(p);
 }
 return result;
}

function sameFloor(from,targets){
 if(targets.some(c=>c.floorId!==from.floorId))throw new Error('Overview paths must stay on the same floor');
}

function coordinates(points,from,to,frame){
 const route=points.map(p=>fromOverviewMeters(p,frame,from.floorId));
 if(route.length){route[0]={...from};route[route.length-1]={...to};}
 return route;
}

/** Region links use one elbow; almost aligned endpoints use a broad two-elbow dogleg. */
export function orthogonalOverviewPath(from,to,frame){
 sameFloor(from,[to]);
 const a=toOverviewMeters(from,frame),b=toOverviewMeters(to,frame),dx=Math.abs(b.x-a.x),dy=Math.abs(b.y-a.y);
 let points;
 if(dx<EPSILON||dy<EPSILON)points=[a,b];
 else if(dx>=4&&dy<4){const y=Math.min(a.y,b.y)-BRANCH_LENGTH;points=[a,{x:a.x,y},{x:b.x,y},b];}
 else if(dy>=4&&dx<4){const x=Math.min(a.x,b.x)-BRANCH_LENGTH;points=[a,{x,y:a.y},{x,y:b.y},b];}
 else points=dx>=dy?[a,{x:b.x,y:a.y},b]:[a,{x:a.x,y:b.y},b];
 return coordinates(compact(points),from,to,frame);
}

// Split overlapping trunks at the same junctions, even for renderers using exact segment keys.
function splitTrunks(routes){
 const junctions=routes.flat();
 return routes.map(route=>{
  const result=route.length?[route[0]]:[];
  for(let i=1;i<route.length;i++){
   const a=route[i-1],b=route[i],horizontal=Math.abs(a.y-b.y)<EPSILON;
   const along=horizontal?'x':'y',cross=horizontal?'y':'x',direction=Math.sign(b[along]-a[along]);
   const inside=junctions.filter(p=>Math.abs(p[cross]-a[cross])<EPSILON&&
    (p[along]-a[along])*direction>EPSILON&&(b[along]-p[along])*direction>EPSILON).sort((p,q)=>(p[along]-q[along])*direction);
   for(const p of inside)if(Math.abs(p[along]-result.at(-1)[along])>EPSILON)result.push({[along]:p[along],[cross]:a[cross]});
   result.push(b);
  }
  return result;
 });
}

/**
 * Presentation tree, independent of SDK routing nodes. The hall fans use one rail.
 * Terminal fans use a north spine and one broad step on each side wing. Gate
 * leaves always run perpendicular to the hall, with shared levels for nearby gates.
 * layoutPoints should contain the full gate set so traffic/floor subsets share a layout.
 */
export function buildOrthogonalOverviewFan(from,targets,frame,{layoutPoints=targets,mode='terminal'}={}){
 sameFloor(from,targets);if(!targets.length)return [];
 const start=toOverviewMeters(from,frame),ends=targets.map(c=>toOverviewMeters(c,frame));
 let routes;
 if(mode==='hall'){
  const y=Math.min(start.y,...ends.map(p=>p.y))-BRANCH_LENGTH;
  routes=ends.map(end=>compact([start,{x:start.x,y},{x:end.x,y},end]));
 }else{
  const layout=layoutPoints.filter(valid).map(c=>toOverviewMeters(c,frame));
  const reach=Math.max(1,...layout.map(p=>Math.abs(p.x))),centralWidth=reach*.18;
  const wings=layout.filter(p=>Math.abs(p.x)>centralWidth);
  const inner=wings.filter(p=>Math.abs(p.x)<=reach*.65);
  const innerLevels=(inner.length?inner:wings.length?wings:layout).map(p=>p.y);
  const baseY=railLevel(innerLevels,median(innerLevels));
  const hub={x:start.x,y:baseY};
  const wing=sign=>{
   const points=wings.filter(p=>Math.sign(p.x)===sign),extent=Math.max(1,...points.map(p=>Math.abs(p.x)));
   const elbow=sign*extent*.65,outer=points.filter(p=>Math.abs(p.x)>Math.abs(elbow));
   const levels=outer.map(p=>p.y);
   return {elbow,y:railLevel(levels,median(levels),baseY+BRANCH_LENGTH)};
  };
  const west=wing(-1),east=wing(1);
  const north=layout.filter(p=>Math.abs(p.x)<=centralWidth).sort((a,b)=>a.y-b.y),bands=[];
  for(const p of north){const last=bands.at(-1);if(!last||p.y-last[0].y>12)bands.push([p]);else last.push(p);}
  routes=ends.map(end=>{
   if(Math.abs(end.x)<=centralWidth){
    const band=bands.find(group=>group.some(p=>Math.abs(p.y-end.y)<EPSILON));
    const y=Math.max(baseY,Math.min(...(band||[end]).map(p=>p.y))-BRANCH_LENGTH);
    return compact([start,hub,{x:0,y:baseY},{x:0,y},{x:end.x,y},end]);
   }
   const arm=end.x<0?west:east;
   if(Math.abs(end.x)<=Math.abs(arm.elbow))return compact([start,hub,{x:end.x,y:baseY},end]);
   return compact([start,hub,{x:arm.elbow,y:baseY},{x:arm.elbow,y:arm.y},{x:end.x,y:arm.y},end]);
  });
 }
 return splitTrunks(routes).map((route,i)=>coordinates(route,from,targets[i],frame));
}
