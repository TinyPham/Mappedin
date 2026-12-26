import labels from '../../backend/mapLegendLabels.json' with {type:'json'};

export function setupLegendEditor(root,request,canEdit) {
  const status=root.querySelector('[role=status]');
  const fields=root.querySelector('fieldset');
  const save=root.querySelector('[data-save]');
  const reload=root.querySelector('[data-load]');
  let version=0,revision,dirty=false;
  const say=(text,error=false)=>{
    status.classList.toggle('error',error);
    status.textContent=text;
  };
  function render(data){
    revision=data.revision;
    dirty=false;
    const editable=data.writable && canEdit();
    save.hidden=!editable;
    fields.disabled=!editable;
    fields.replaceChildren();
    for(const [key,[name]] of Object.entries(labels)){
      const box=document.createElement('input');
      box.type='checkbox';
      box.value=key;
      box.checked=!data.hidden.includes(key);
      const label=document.createElement('label');
      label.append(box,name);
      fields.append(label);
    }
    say(editable?'':'Bạn đang ở chế độ chỉ xem.');
  }
  fields.onchange=()=>{dirty=true;say('Có thay đổi chưa lưu.')};
  async function load(){
    const token=++version;
    say('Đang tải…');
    fields.disabled=reload.disabled=true;
    save.hidden=true;
    try {
      const data=await request('/admin/map-legend');
      if(token===version)render(data);
    }catch(e){if(token===version)say(e.message,true)}
    finally{if(token===version)reload.disabled=false}
  }
  root.ontoggle=()=>{if(root.open && revision===undefined)void load()};
  reload.onclick=()=>{if(!dirty||confirm('Bỏ thay đổi chưa lưu và tải lại?'))void load()};
  save.onclick=async()=>{
    if(!canEdit()||fields.disabled||save.hidden)return;
    const hidden=Array.from(fields.querySelectorAll('input:not(:checked)'),input=>input.value);
    if(hidden.length===Object.keys(labels).length&&!confirm('Ẩn tất cả nhóm trong chú thích trên web và kiosk?'))return;
    const token=version;
    fields.disabled=save.disabled=reload.disabled=true;
    say('Đang lưu…');
    try{
      const result=await request('/admin/map-legend',{method:'PUT',body:JSON.stringify({hidden,revision})});
      if(token!==version)return;
      revision=result.revision;
      dirty=false;
      say('Đã lưu. Web và kiosk sẽ cập nhật trong khoảng một phút.');
    }catch(e){if(token===version)say(e.message,true)}
    finally{if(token===version)fields.disabled=save.disabled=reload.disabled=false}
  };
  return {reset(){
    version++;
    revision=undefined;
    dirty=false;
    root.open=false;
    fields.replaceChildren();
    save.hidden=true;
    save.disabled=reload.disabled=false;
    say('');
  }};
}
