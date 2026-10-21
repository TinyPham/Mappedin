const clamp=n=>Math.max(0,Math.min(1,n));
const key=p=>`${p.floorId}:${p.longitude.toFixed(8)}:${p.latitude.toFixed(8)}`;
const interpolate=(a,b,t)=>({...a,latitude:a.latitude+(b.latitude-a.latitude)*t,longitude:a.longitude+(b.longitude-a.longitude)*t});

/** Split overlapping routes into one network: the common trunk is painted once. */
export function buildOverviewNetwork(routes){
 const latitude=routes[0]?.coordinates[0]?.latitude||0;
 const scale=111320*Math.cos(latitude*Math.PI/180);
 const xy=p=>[p.longitude*scale,p.latitude*111320];
 const raw=[];
 for(const route of routes){let distance=0;for(let i=1;i<route.coordinates.length;i++){
  const a=route.coordinates[i-1],b=route.coordinates[i],A=xy(a),B=xy(b),length=Math.hypot(B[0]-A[0],B[1]-A[1]);
  if(length>.05)raw.push({a,b,A,B,length,distance});distance+=length;
 }}
 const endpoints=raw.flatMap(s=>[s.a,s.b]);
 const unique=new Map();
 for(const s of raw){
  const dx=s.B[0]-s.A[0],dy=s.B[1]-s.A[1],cuts=[0,1];
  for(const point of endpoints){
   if(point.floorId!==s.a.floorId)continue;
   const P=xy(point),px=P[0]-s.A[0],py=P[1]-s.A[1];
   const t=(px*dx+py*dy)/(s.length*s.length);
   if(t>.00001&&t<.99999&&Math.abs(px*dy-py*dx)/s.length<.08)cuts.push(t);
  }
  cuts.sort((a,b)=>a-b);
  for(let i=1;i<cuts.length;i++){
   if((cuts[i]-cuts[i-1])*s.length<.05)continue;
   const a=interpolate(s.a,s.b,cuts[i-1]),b=interpolate(s.a,s.b,cuts[i]);
   const id=[key(a),key(b)].sort().join('|'),startDistance=s.distance+cuts[i-1]*s.length;
   const existing=unique.get(id);
   if(!existing||startDistance<existing.startDistance)unique.set(id,{a,b,length:(cuts[i]-cuts[i-1])*s.length,startDistance});
  }
 }
 const edges=[...unique.values()];
 return {edges,totalDistance:Math.max(1,...edges.map(e=>e.startDistance+e.length))};
}

/** Pixel-sized vector effects anchored to the SDK's floor-attached static markers. */
export function createOverviewVectorLayer({mapView,coordinate}){
 if(typeof document==='undefined'||!mapView.container)return null;
 const ns='http://www.w3.org/2000/svg';
 const make=(name,attrs={})=>{const el=document.createElementNS(ns,name);for(const [k,v] of Object.entries(attrs))el.setAttribute(k,String(v));return el;};
 const svg=make('svg',{'aria-hidden':'true',class:'airport-overview-vector-layer'});
 svg.style.cssText='position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:hidden;z-index:849';
 mapView.container.append(svg);
 const records=new Map();let lastElapsed=0;
 const anchor=point=>{
  const marker=mapView.Markers.add(coordinate(point),'<span class="airport-overview-vector-anchor" style="display:block;width:1px;height:1px;opacity:0"></span>',
   {interactive:false,rank:'always-visible',placement:'center',dynamicResize:false,occlude:false});
  marker.contentEl.style.opacity='0';return marker;
 };
 const remove=record=>{record.group.remove();for(const marker of record.anchors.values())mapView.Markers.remove(marker);};
 const screen=(marker,rect)=>{
  const r=marker.contentEl.parentElement.getBoundingClientRect();return {x:r.left+r.width/2-rect.left,y:r.top+r.height/2-rect.top};
 };
 const render=elapsed=>{
  lastElapsed=elapsed;
  const rect=mapView.container.getBoundingClientRect(),sidebar=document.getElementById('main-sidebar-left')?.getBoundingClientRect();
  svg.setAttribute('viewBox',`0 0 ${rect.width} ${rect.height}`);
  svg.style.clipPath=`inset(0 0 0 ${Math.max(0,sidebar?.width?sidebar.right-rect.left:0)}px)`;
  for(const [floorId,record] of records){
   record.group.style.display=mapView.currentFloor?.id===floorId?'':'none';if(record.group.style.display)continue;
   const distance=record.network.totalDistance*record.reveal;
   for(const item of record.items){
    const {edge,halo,line,head,flow}=item;
    const a=screen(record.anchors.get(key(edge.a)),rect),b=screen(record.anchors.get(key(edge.b)),rect);
    const fraction=clamp((distance-edge.startDistance)/edge.length);
    const end={x:a.x+(b.x-a.x)*fraction,y:a.y+(b.y-a.y)*fraction};
    const d=`M${a.x.toFixed(2)},${a.y.toFixed(2)} L${end.x.toFixed(2)},${end.y.toFixed(2)}`;
    halo.setAttribute('d',d);line.setAttribute('d',d);
    const length=Math.hypot(b.x-a.x,b.y-a.y),angle=Math.atan2(b.y-a.y,b.x-a.x)*180/Math.PI;
    const visible=length*fraction;
    head.style.display=fraction>0&&visible>12&&(fraction<1||item.terminal)?'':'none';
    head.setAttribute('transform',`translate(${end.x},${end.y}) rotate(${angle})`);
    // Three evenly spaced small chevrons at most, advancing on the same paused clock.
    flow.replaceChildren();
    if(visible>28){
     const spacing=Math.max(65,length/3),offset=(elapsed*.035)%spacing;
     for(let pos=offset+12;pos<visible-10;pos+=spacing){
      const t=pos/Math.max(1,length),x=a.x+(b.x-a.x)*t,y=a.y+(b.y-a.y)*t;
      flow.append(make('path',{d:'M-4,-3 L0,0 L-4,3',fill:'none',stroke:'#ffffff','stroke-width':1.8,'stroke-linecap':'square','stroke-linejoin':'miter',transform:`translate(${x},${y}) rotate(${angle})`}));
     }
    }
   }
   for(const target of record.targets){
    const p=screen(record.anchors.get(key(target.point)),rect);
    target.label.setAttribute('x',p.x+10);target.label.setAttribute('y',p.y+13);
   }
  }
 };
 const refresh=()=>render(lastElapsed);
 mapView.on?.('camera-change',refresh);mapView.on?.('floor-change',refresh);
 return {
  setChapter(chapter,color){
   if(!chapter.paths.length)return;
   const old=records.get(chapter.floorId);if(old)remove(old);
   const network=buildOverviewNetwork(chapter.paths),anchors=new Map(),group=make('g'),items=[],targets=[];
   // Keep all halos below all colored lines, so junctions have no white seams.
   const halos=make('g'),lines=make('g'),arrows=make('g'),labels=make('g');group.append(halos,lines,arrows,labels);svg.append(group);
   const starts=new Set(network.edges.map(edge=>key(edge.a)));
   for(const edge of network.edges){
    for(const p of [edge.a,edge.b])if(!anchors.has(key(p)))anchors.set(key(p),anchor(p));
    const halo=make('path',{fill:'none',stroke:'#ffffff','stroke-width':7,'stroke-linejoin':'miter','stroke-linecap':'butt',opacity:.94});
    const line=make('path',{fill:'none',stroke:color,'stroke-width':3.6,'stroke-linejoin':'miter','stroke-linecap':'butt'});
    const head=make('path',{d:'M1,0 L-11,-6 L-8,0 L-11,6 Z',fill:color,stroke:'#ffffff','stroke-width':1.3,'stroke-linejoin':'miter'});
    const flow=make('g');halos.append(halo);lines.append(line);arrows.append(flow,head);items.push({edge,halo,line,head,flow,terminal:!starts.has(key(edge.b))});
   }
   for(const route of chapter.paths){
    if(!route.gateNo)continue;
    const point=route.coordinates.at(-1);if(!anchors.has(key(point)))anchors.set(key(point),anchor(point));
    const label=make('text',{fill:'#173b6d',stroke:'#ffffff','stroke-width':3,'paint-order':'stroke','font-size':11,'font-weight':700,'font-family':'system-ui, sans-serif','aria-label':`Gate ${route.gateNo}`});
    label.textContent=String(route.gateNo);labels.append(label);targets.push({point,label});
   }
   records.set(chapter.floorId,{network,anchors,group,items,targets,reveal:0});render(lastElapsed);
  },
  draw(floorId,reveal,elapsed){const record=records.get(floorId);if(record)record.reveal=reveal;render(elapsed);},
  clear(){for(const r of records.values())remove(r);records.clear();svg.replaceChildren();},
  destroy(){this.clear();mapView.off?.('camera-change',refresh);mapView.off?.('floor-change',refresh);svg.remove();},
  get count(){return [...records.values()].reduce((sum,r)=>sum+r.network.edges.length,0);},
 };
}
