import {shortcutCatalog} from '../ui/mapShortcuts.js';

export function setupShortcutEditor(root, request, getKiosks, canEdit) {
  let config, catalog, current, writable, version=0, saving=false;
  const panel = root.querySelector('.shortcut-editor');
  const status = root.querySelector('[role=status]');
  const say = (text,error=false) => {
    status.textContent=text;
    status.classList.toggle('error',error);
  };
  const el = (tag, text='', cls='') => {
    const node=document.createElement(tag);
    node.className=cls;
    node.textContent=text;
    return node;
  };
  function button(text,action,disabled=false,primary=false) {
    const b=el('button',text,primary?'primary-button compact':'secondary-button');
    b.type='button';
    b.disabled=disabled;
    b.onclick=action;
    return b;
  }
  function field(label,control) {
    const node=el('label',label);
    node.append(control);
    return node;
  }
  function render() {
    const scope=el('select');
    scope.add(new Option('Web và kiosk chưa gán nhóm','-1'));
    config.groups.forEach((g,i)=>scope.add(new Option(g.name||'Nhóm mới',String(i))));
    scope.value=String(current);
    scope.onchange=()=>{current=Number(scope.value);render()};
    const group=config.groups[current];
    const items=(group||config).items;
    const head=el('div','','shortcut-tools');
    head.append(field('Áp dụng cho',scope));
    if(writable)head.append(button('+ Nhóm kiosk',()=>{
      config.groups.push({name:'',kiosks:[],items:structuredClone(config.items)});
      current=config.groups.length-1;
      render();
      panel.querySelector('input[type=text]').focus();
    },config.groups.length>=100));
    panel.replaceChildren(head);
    const body=el('fieldset');
    body.disabled=!writable||saving;
    if(group){
      const name=el('input');
      name.type='text';name.maxLength=80;name.value=group.name;
      name.oninput=()=>{group.name=name.value;scope.selectedOptions[0].text=name.value||'Nhóm mới'};
      const info=el('div','','shortcut-tools');
      info.append(field('Tên nhóm',name),button('Xóa nhóm',()=>{
        if(!confirm('Xóa nhóm này? Các kiosk trong nhóm sẽ dùng lối tắt mặc định sau khi lưu.'))return;
        config.groups.splice(current,1);current=-1;render();
      }));
      body.append(info);
      const devices=el('div','','shortcut-devices');
      const known=new Map(getKiosks().map(k=>[k.kioskId.toUpperCase(),k.displayName]));
      for (const id of group.kiosks) if(!known.has(id))known.set(id,'Không còn trong danh sách');
      for(const [id,title] of known){
        const other=config.groups.find(g=>g!==group&&g.kiosks.includes(id));
        const box=el('input');box.type='checkbox';box.checked=group.kiosks.includes(id);box.disabled=!!other;
        box.onchange=()=>{group.kiosks=box.checked?[...group.kiosks,id]:group.kiosks.filter(k=>k!==id)};
        const label=el('label',title+' · '+id+(other?' ('+other.name+')':''));
        label.prepend(box);devices.append(label);
      }
      if(!known.size)devices.textContent='Chưa có kiosk để gán.';
      body.append(el('strong','Thiết bị trong nhóm'),devices);
    }
    body.append(el('strong','Thứ tự hiển thị · '+items.length+'/4'));
    items.forEach((item,i)=>{
      const row=el('div','','shortcut-row');
      const selection=el('select');
      selection.setAttribute('aria-label','Lối tắt '+(i+1));
      if(!catalog.some(c=>c.key===item.key))selection.add(new Option('Chọn lại danh mục',item.key));
      for(const c of catalog){
        const option=new Option(c.parent?c.parent+' / '+c.vn:c.vn+' (tất cả)',c.key);
        option.disabled=items.some(x=>x!==item&&x.key===c.key);
        selection.add(option);
      }
      selection.value=item.key;
      selection.onchange=()=>{item.key=selection.value;render()};
      const enabled=el('input');enabled.type='checkbox';enabled.checked=item.enabled;
      enabled.onchange=()=>{item.enabled=enabled.checked};
      const label=el('label','Bật');label.prepend(enabled);
      function move(to) { [items[i],items[to]]=[items[to],items[i]];render() }
      row.append(selection,label,button('↑',()=>move(i-1),!i),button('↓',()=>move(i+1),i===items.length-1),
        button('Xóa',()=>{items.splice(i,1);render()}));
      row.children[2].setAttribute('aria-label','Đưa lên');
      row.children[3].setAttribute('aria-label','Đưa xuống');
      body.append(row);
    });
    const actions=el('div','','shortcut-tools');
    const next=catalog.find(c=>!items.some(x=>x.key===c.key));
    if(writable)actions.append(button('+ Lối tắt',()=>{items.push({key:next.key,enabled:true});render()},!next||items.length>=4));
    actions.append(button('Tải lại',()=>{if(confirm('Tải lại và bỏ các thay đổi chưa lưu?'))void load()},saving));
    if(writable)actions.append(button(saving?'Đang lưu…':'Lưu tất cả',save,saving,true));
    panel.append(body,actions);
    panel.querySelectorAll('button,select').forEach(n=>{if(saving)n.disabled=true});
  }
  async function save(){
    if(saving||!canEdit()||!writable)return;
    const token=version;
    saving=true;render();say('');
    try{
      const result=await request('/admin/map-shortcuts',{method:'PUT',body:JSON.stringify(config)});
      if(token!==version)return;
      config=result;
      say('Đã lưu. Bản đồ sẽ cập nhật trong khoảng một phút hoặc khi tải lại.');
    }catch(e){if(token===version)say(e.message,true)}
    finally{if(token===version){saving=false;render()}}
  }
  async function load(){
    const token=++version;
    say('Đang tải…');panel.replaceChildren();
    try{
      const data=await request('/admin/map-shortcuts');
      if(token!==version)return;
      config=data.config;current=-1;catalog=shortcutCatalog(data.tree);
      writable=data.writable&&canEdit();
      say(writable?'':'Bạn đang ở chế độ chỉ xem.');
      render();
    }catch(e){if(token===version){say(e.message,true);panel.replaceChildren(button('Thử lại',load))}}
  }
  root.ontoggle=()=>{
    if (!root.open) return;
    if (!config) void load();
    else render();
  };
  return {
    reset(){version++;saving=false;config=null;root.open=false;panel.replaceChildren();say('')},
    refreshDevices(){if(config&&root.open)render()}
  };
}
