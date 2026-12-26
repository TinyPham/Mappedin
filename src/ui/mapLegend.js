import {legendRows,legendText,highlightAreas} from '../map/areaLegend.js';

export function setupMapLegend({view,api,objects,describe,language,floors,getColors,setColors}) {
  const toggle=document.getElementById('legend-toggle');
  const panel=document.getElementById('map-legend');
  const floorSelect=document.getElementById('floor-selector');
  const list=panel.querySelector('.legend-list');
  const hint=panel.querySelector('.legend-hint');
  const close=panel.querySelector('.legend-close');
  const clear=panel.querySelector('.legend-clear');
  const zoom=panel.querySelector('.legend-zoom');
  const t=key=>legendText(key,language());
  let hidden=[],remove,active,pending=false;
  function reset(){
    remove?.();
    remove=undefined;
    active?.setAttribute('aria-pressed','false');
    active=null;
    panel.classList.remove('legend-selected');
    zoom.onclick=null;
  }
  function hide(){
    reset();
    panel.hidden=true;
    toggle.setAttribute('aria-expanded','false');
  }
  function position(){
    if (panel.hidden) return;
    const rect=toggle.getBoundingClientRect();
    const mobile=innerWidth<=768;
    const left=mobile?10:Math.min(innerWidth-panel.offsetWidth-12,toggle.parentElement.getBoundingClientRect().left);
    panel.style.left=Math.max(10,left)+'px';
    // A tall directions sheet can leave too little room above the toggle.
    // Keep the close button and at least a few rows inside the viewport.
    const edge=mobile?Math.min(innerHeight-rect.top+8,Math.max(10,innerHeight-254)):rect.bottom+8;
    const available=innerHeight-edge-16;
    const headerBottom=document.getElementById('sidebar-header').getBoundingClientRect().bottom;
    const belowHeader=available-headerBottom;
    panel.style.top=mobile?'auto':edge+'px';
    panel.style.bottom=mobile?edge+'px':'auto';
    panel.style.maxHeight=Math.min(520,mobile&&belowHeader>=240?belowHeader:available)+'px';
  }
  function button(text){
    const b=document.createElement('button');
    b.type='button';
    const label=document.createElement('span');
    label.textContent=text;b.append(label);list.append(b);
    return b;
  }
  function render(){
    const title=t('title');
    toggle.title=title;
    toggle.setAttribute('aria-label',title);
    panel.querySelector('strong').textContent=title;
    close.setAttribute('aria-label',t('close'));
    clear.textContent=t('clear');
    zoom.textContent=t('zoom');
    if(panel.hidden)return;
    reset();
    list.replaceChildren();list.scrollTop=0;
    const id=view.currentFloor?.id;
    const options=Array.from(floorSelect.options);
    panel.querySelector('.legend-floor').textContent=options.find(o=>o.value===id)?.text||'';
    if(!floors.has(id)){
      hint.textContent=t('choose');
      for(const option of options.filter(o=>floors.has(o.value))){
        const b=button(option.text);
        b.className='legend-floor-choice';
        b.onclick=()=>{
          floorSelect.value=option.value;
          floorSelect.dispatchEvent(new Event('change',{bubbles:true}));
        };
      }
    }else{
      const rows=legendRows(objects(),id,describe,hidden,language());
      hint.textContent=t(rows.length?'hint':'empty');
      for(const row of rows){
        const b=button(row.label);
        b.dataset.zone=row.group;
        b.setAttribute('aria-pressed','false');
        const swatch=document.createElement('i');
        swatch.style.backgroundColor=row.color;
        b.prepend(swatch);
        b.title=row.label+' · '+row.color;
        b.onclick=()=>{
          const wasActive=b===active;
          reset();
          if(wasActive)return;
          remove=highlightAreas(view,row.objects);
          if(!remove)return;
          active=b;
          b.setAttribute('aria-pressed','true');
          zoom.onclick=()=>{
            const mobile=innerWidth<=768;
            const sidebar=document.getElementById('main-sidebar-left');
            const left=mobile||sidebar.classList.contains('sidebar-collapsed')?0:sidebar.offsetWidth;
            const bottom=mobile?Math.min(innerHeight*0.45,innerHeight-panel.getBoundingClientRect().top):24;
            void view.Camera.focusOn(row.objects,{
              duration:650,maxZoomLevel:20,
              padding:{top:mobile?Math.min(innerHeight*0.32,document.getElementById('sidebar-header').offsetHeight):72,
                bottom,left:left+12,right:64}
            });
          };
          panel.classList.add('legend-selected');
          position();
        };
      }
    }
    position();
  }
  toggle.onclick=()=>{
    if(!panel.hidden){hide();return}
    document.getElementById('custom-floor-wrapper').classList.remove('open');
    panel.hidden=false;
    toggle.setAttribute('aria-expanded','true');
    render();
  };
  close.onclick=()=>{hide();toggle.focus({preventScroll:true})};
  clear.onclick=reset;
  document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!panel.hidden)close.click()});
  document.addEventListener('pointerdown',e=>{
    if(!panel.hidden&&!panel.contains(e.target)&&!toggle.contains(e.target)&&
       !e.target.closest('#mappedin-map'))hide();
  },true);
  view.on('floor-change',render);
  window.addEventListener('language-change',render);
  window.addEventListener('resize',position);
  const sizeObserver=new ResizeObserver(position);
  sizeObserver.observe(document.getElementById('sidebar-header'));
  sizeObserver.observe(document.getElementById('directions-tab-content'));
  window.addEventListener('area-colors-updated',render);
  document.getElementById('floor-options').addEventListener('floor-options-rendered',()=>{
    if(!panel.hidden)panel.querySelector('.legend-floor').textContent=floorSelect.selectedOptions[0]?.text||'';
  });
  async function sync(){
    if(pending||document.hidden)return;
    pending=true;
    const previous=getColors();
    try{
      const res=await fetch(api+'/map-legend',{cache:'no-store',signal:AbortSignal.timeout(8000)});
      if(!res.ok)return;
      const data=await res.json();
      if(!Array.isArray(data.hidden)||!data.areaColors)return;
      const configChanged=hidden.join()!==data.hidden.join();
      hidden=data.hidden;
      const next=data.areaColors;
      if(previous===getColors() && (Object.keys(next).length!==Object.keys(previous).length||
        Object.keys(next).some(id=>previous[id]!==next[id])))setColors(next);
      else if(configChanged)render();
    }catch{ /* An offline map retains its last known colours. */ }
    finally{pending=false}
  }
  render();
  void sync();
  window.setInterval(sync,60000);
  document.addEventListener('visibilitychange',sync);
}
