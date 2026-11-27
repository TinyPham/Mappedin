// Display-only reconciliation with the currently loaded native transportation
// geometry. Never feed this result back to routing, distances or instructions.
export function alignRoadDisplay(coordinates,features,{maxOffsetMeters=30,sampleMeters=8}={}){
 if(coordinates.length<2||!features.length)return coordinates.map(p=>[...p]);
 const sy=111320,sx=sy*Math.cos(coordinates[0][1]*Math.PI/180);
 const distance=(a,b)=>Math.hypot((a[0]-b[0])*sx,(a[1]-b[1])*sy);
 const lines=[],classes=[],seen=new Set();
 for(const feature of features){
  if(!['motorway','trunk','primary','secondary','tertiary','minor','service','track','path','street','residential'].includes(feature.properties?.class))continue;
  if(feature.properties?.brunnel==='tunnel')continue;
  const parts=feature.geometry?.type==='LineString'?[feature.geometry.coordinates]:feature.geometry?.type==='MultiLineString'?feature.geometry.coordinates:[];
  for(const points of parts){const key=JSON.stringify(points);if(points.length>1&&!seen.has(key)){seen.add(key);lines.push(points);classes.push(feature.properties.class);}}
 }
 if(!lines.length)return coordinates.map(p=>[...p]);
 const segments=[];
 for(const [line,points] of lines.entries())for(let i=1;i<points.length;i++){
  const a=points[i-1],b=points[i],dx=(b[0]-a[0])*sx,dy=(b[1]-a[1])*sy,length=Math.hypot(dx,dy);
  if(length>0)segments.push({line,roadClass:classes[line],index:i-1,a,b,dx,dy,length});
 }
 function pointOnSegment(p,s){
  const t=Math.max(0,Math.min(1,((p[0]-s.a[0])*sx*s.dx+(p[1]-s.a[1])*sy*s.dy)/(s.length*s.length)));
  return distance(p,[s.a[0]+t*(s.b[0]-s.a[0]),s.a[1]+t*(s.b[1]-s.a[1])])<0.2;
 }
 function connected(u,v){return [u.a,u.b].some(p=>pointOnSegment(p,v))||[v.a,v.b].some(p=>pointOnSegment(p,u));}
 function match(p,direction){
  const candidates=[];
  for(const s of segments){
   if(p[0]<Math.min(s.a[0],s.b[0])-maxOffsetMeters/sx||p[0]>Math.max(s.a[0],s.b[0])+maxOffsetMeters/sx||p[1]<Math.min(s.a[1],s.b[1])-maxOffsetMeters/sy||p[1]>Math.max(s.a[1],s.b[1])+maxOffsetMeters/sy)continue;
   if(Math.abs(s.dx*direction[0]+s.dy*direction[1])/s.length<0.5)continue;
   const t=Math.max(0,Math.min(1,((p[0]-s.a[0])*sx*s.dx+(p[1]-s.a[1])*sy*s.dy)/(s.length*s.length)));
   const point=[s.a[0]+t*(s.b[0]-s.a[0]),s.a[1]+t*(s.b[1]-s.a[1])],offset=distance(p,point);
   if(offset<=maxOffsetMeters)candidates.push({...s,t,point,offset});
  }
  candidates.sort((a,b)=>a.offset-b.offset);
  return candidates.slice(0,6);
 }
 function pathBetween(u,v,step){
  if(!u||!v)return null;let path=null;
  if(u.line===v.line){
   const forward=u.index+u.t<=v.index+v.t,points=lines[u.line];path=[u.point];
   if(forward){for(let k=u.index+1;k<=v.index;k++)path.push(points[k]);}
   else {for(let k=u.index;k>v.index;k--)path.push(points[k]);}
   path.push(v.point);
  }else{
   for(const x of [u.a,u.b])if(pointOnSegment(x,v))path=[u.point,x,v.point];
   for(const x of [v.a,v.b])if(pointOnSegment(x,u))path=[u.point,x,v.point];
  }
  if(path){let length=0;for(let k=1;k<path.length;k++)length+=distance(path[k-1],path[k]);if(length>step*2+4)return null;}
  return path;
 }

 const samples=[];
 for(let i=1;i<coordinates.length;i++){
  const a=coordinates[i-1],b=coordinates[i],length=distance(a,b);if(!length)continue;
  const direction=[(b[0]-a[0])*sx/length,(b[1]-a[1])*sy/length],count=Math.ceil(length/sampleMeters);
  for(let j=i===1?0:1;j<=count;j++){const t=j/count,p=[a[0]+t*(b[0]-a[0]),a[1]+t*(b[1]-a[1])];samples.push({p,candidates:[...match(p,direction),null]});}
 }
 if(!samples.length)return coordinates.map(p=>[...p]);
 // Sequence matching penalizes discontinuous jumps, so a side street that
 // briefly approaches the provider line cannot steal a continuing road run.
 let previous=[];const histories=[],forwardCosts=[];
 for(let i=0;i<samples.length;i++){
  const sample=samples[i],history=[];
  const costs=sample.candidates.map(candidate=>{
   const observation=candidate?candidate.offset*candidate.offset:maxOffsetMeters**2;
   if(!i){history.push(-1);return observation;}
   let best=Infinity,parent=0;
   for(let j=0;j<previous.length;j++){
    const before=samples[i-1].candidates[j],path=pathBetween(before,candidate,distance(samples[i-1].p,sample.p));
    const transition=(!before&&!candidate)?0:path?(before.roadClass===candidate.roadClass?0:1000):maxOffsetMeters**2*6;
    const cost=previous[j]+transition+observation;
    if(cost<best){best=cost;parent=j;}
   }
   history.push(parent);return best;
  });previous=costs;histories.push(history);forwardCosts.push(costs);
 }
 let chosen=previous.indexOf(Math.min(...previous));
 for(let i=samples.length-1;i>=0;i--){samples[i].match=samples[i].candidates[chosen];chosen=histories[i][chosen];}
 let backward=samples.at(-1).candidates.map(()=>0);
 for(let i=samples.length-1;i>=0;i--){
  const sample=samples[i];
  if(i<samples.length-1){const next=samples[i+1],step=distance(sample.p,next.p);backward=sample.candidates.map(candidate=>Math.min(...next.candidates.map((after,j)=>{
   const path=pathBetween(candidate,after,step);
   const transition=(!candidate&&!after)?0:path?(candidate.roadClass===after.roadClass?0:1000):maxOffsetMeters**2*6;
   return backward[j]+transition+(after?after.offset**2:maxOffsetMeters**2);
  })));}
  const totals=forwardCosts[i].map((value,j)=>value+backward[j]),bestIndex=totals.indexOf(Math.min(...totals)),best=sample.candidates[bestIndex];
  if(best&&sample.candidates.some((c,j)=>c&&c.line!==best.line&&!connected(c,best)&&distance(c.point,best.point)>2&&totals[j]-totals[bestIndex]<9))sample.match=null;
 }
 const output=[];const push=p=>{if(!output.length||distance(output.at(-1),p)>0.01)output.push([...p]);};
 for(let i=1;i<samples.length;i++){
  const a=samples[i-1],b=samples[i];const path=pathBetween(a.match,b.match,distance(a.p,b.p));
  if(path)path.forEach(push);else {push(a.p);push(b.p);}
 }
 return output.length>1?output:coordinates.map(p=>[...p]);
}
