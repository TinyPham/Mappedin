/**
 * Native indoor coordinates are routing data, never a passenger-facing subtitle.
 * @template {{kind?: string, name?: string, label?: string, latitude?: number, longitude?: number,
 *   floor?: {id?: string}, floorId?: string, coordinate?: {floorId?: string}, anchor?: {floorId?: string}}} Node
 * @param {Node} node
 * @param {{getName?: (node: Node) => string, getFloorName?: (floorId: string) => string}} options
 */
export function journeyNodePresentation(node,{getName=n=>n?.name||'',getFloorName=()=>''}={}){
 const outdoor=node?.kind==='outdoor';
 const name=outdoor?(node.label||node.name||'Địa điểm ngoài nhà ga'):getName(node)||node?.name||'';
 const floorId=node?.floor?.id||node?.floorId||node?.coordinate?.floorId||node?.anchor?.floorId;
 const subtitle=outdoor&&Number.isFinite(node.latitude)&&Number.isFinite(node.longitude)?
  `${node.latitude.toFixed(6)}, ${node.longitude.toFixed(6)}`:outdoor?'':getFloorName(floorId)||'';
 return {name,subtitle,outdoor,scope:outdoor?'Ngoài nhà ga':'Nhà ga T1'};
}

export function decorateJourneyNodeRows(container,nodes,{getName,getFloorName,icon}={}){
 Array.from(container.querySelectorAll('input')).forEach((input,index)=>{
  const node=nodes[index],field=input.parentElement,row=field?.parentElement;
  if(!field||!row)return;
  const presentation=journeyNodePresentation(node,{getName,getFloorName});
  row.classList.add('journey-node-row');field.classList.add('journey-node-field');
  input.classList.add('journey-node-name');
  if(node&&!input.readOnly)input.value=presentation.name;
  const label=field.querySelector('div');
  if(label){label.classList.add('journey-node-label');label.textContent=[index===0?'Đi từ':index===nodes.length-1?'Đi đến':'Điểm dừng',node?presentation.scope:null].filter(Boolean).join(' · ');}
  if(presentation.subtitle){const subtitle=input.ownerDocument.createElement('span');subtitle.className=presentation.outdoor?'journey-node-coordinate':'journey-node-floor';subtitle.textContent=presentation.subtitle;field.append(subtitle);}
  const slot=field.previousElementSibling;
  if(slot&&icon){slot.classList.add('journey-node-icon');slot.innerHTML=icon(node?.journeyRole==='arrival-air-origin'?'airplane':index===0?'send':index===nodes.length-1?'flag':presentation.outdoor?'map-pin':'door-open');}
 });
}
