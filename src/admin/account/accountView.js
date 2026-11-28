import {permissionMatrix,normalizePermissions} from './permissions.js';
import {createStoreAccessEditor} from './storeAccessView.js';

const featureNames={dashboard:'Tổng quan',kiosks:'Kiosk',locations:'Khu vực & POI',places:'Hồ sơ Place',categories:'Danh mục',floors:'Tòa nhà và tầng',assets:'Tài nguyên',releases:'Phát hành',models:'Model 3D','runtime-settings':'Cấu hình hiển thị',integrations:'Tích hợp',approvals:'Duyệt và lên lịch',services:'Dịch vụ',partners:'Đối tác',campaigns:'Ưu đãi',bookings:'Đặt chỗ'};
const actionNames={view:'Xem',create:'Tạo',edit:'Sửa',delete:'Xóa',approve:'Duyệt'};
function describePermissions(permissions,otherPermissions){
  const other=new Set(otherPermissions);
  return permissions.filter(code=>!other.has(code)).map(code=>{
    const [feature,action]=code.split(':');
    return featureNames[feature]&&actionNames[action]?`${featureNames[feature]} – ${actionNames[action]}`:code;
  }).join(', ')||'—';
}
function node(parent,tag,text) {
  const element=document.createElement(tag);
  if(text!==undefined) element.textContent=text;
  parent.append(element);
  return element;
}
export function createAccountManager({root,request}) {
  let generation=0,active=false,busy=false,items=[],selected=null;
  let storeWorkspace=false;
  const get=id=>root.querySelector('#'+id);
  const form=get('account-user-form'), matrix=get('account-permissions'), status=get('account-manager-message');
  const resetForm=get('account-reset-form'), password=get('account-user-password'), resetPassword=get('account-reset-password');
  const username=get('account-user-name'), enabled=get('account-user-active');
  const storeRestricted=get('account-store-restricted');
  const storeAccess=createStoreAccessEditor({
    groupsRoot:get('account-store-groups'), scopeRoot:get('account-store-scope'),request,
    onScopeLoaded(id,{restricted,revision},previousRevision){
      if(selected?.id!==id || revision<selected.tokenVersion)return;
      selected.placeRestricted=restricted;
      // Carry a successful scope write's version forward only when the
      // account form was loaded at the version that the write replaced.
      if(selected.tokenVersion===previousRevision)selected.tokenVersion=revision;
      sync();
    }
  });
  const history=get('account-history'), historyBody=get('account-history-body'), historyMore=get('account-history-more');
  const historyStatus=get('account-history-message'), historyTable=get('account-history-table');
  let historyRevision=0, historyCursor=null, historyLoading=false, historyLoaded=false;
  const controls=new Map();
  const table=node(matrix,'table'); table.className='account-permission-table';
  const head=node(node(table,'thead'),'tr');
  node(head,'th','Chức năng');
  for(const name of Object.values(actionNames)) node(head,'th',name);
  const body=node(table,'tbody');
  for(const [feature,actions] of Object.entries(permissionMatrix)) {
    const row=node(body,'tr');node(row,'th',featureNames[feature]);
    for(const [action,name] of Object.entries(actionNames)) {
      const cell=node(row,'td');
      if(!actions.includes(action)) {cell.textContent='—';continue;}
      const input=node(cell,'input');input.type='checkbox';input.value=feature+':'+action;
      input.setAttribute('aria-label',featureNames[feature]+' – '+name);controls.set(input.value,input);
      input.addEventListener('change',()=>{
        if(action==='view'&&!input.checked) for(const other of actions) controls.get(feature+':'+other).checked=false;
        sync();
      });
    }
  }
  function message(value='',error=false){status.textContent=value;status.classList.toggle('error',error);}
  function sync(){
    const locked=busy||!active;
    const restricted=selected?selected.placeRestricted===true:storeWorkspace&&storeRestricted.checked;
    get('account-store-restricted-field').hidden=!storeWorkspace||Boolean(selected);
    get('account-permission-fields').hidden=restricted;
    storeRestricted.disabled=locked||Boolean(selected);
    for(const [code,input] of controls) {
      const [feature,action]=code.split(':');
      input.disabled=locked||restricted||(action!=='view'&&!controls.get(feature+':view').checked);
    }
    username.disabled=locked||Boolean(selected);
    password.disabled=locked||Boolean(selected);
    enabled.disabled=locked||!selected;
    resetPassword.disabled=locked||!selected;
    for(const button of root.querySelectorAll('button:not(#account-store-scope button, #account-store-groups button)')) button.disabled=locked;
    historyMore.disabled=locked||historyLoading;
  }
  function choose(item=null){
    const keepHistoryOpen=history.open&&selected?.id===item?.id;
    selected=item;
    form.reset();resetForm.reset();
    username.value=item?.username??'';
    enabled.checked=item?.isActive??true;
    password.required=!item;
    get('account-create-password-field').hidden=Boolean(item);
    get('account-active-field').hidden=!item;
    resetForm.hidden=!item;
    ++historyRevision;
    historyCursor=null;historyLoading=false;historyLoaded=false;
    history.hidden=!item;history.open=Boolean(item&&keepHistoryOpen);
    historyBody.replaceChildren();historyStatus.textContent='';historyTable.hidden=true;historyMore.hidden=true;
    get('account-user-title').textContent=item?'Sửa tài khoản '+item.username:'Tạo tài khoản vận hành';
    const permissions=new Set(item?.permissions??[]);
    for(const [code,input] of controls) input.checked=permissions.has(code);
    storeAccess.selectAccount(item?.id??null);
    sync();
    if(history.open)void loadHistory();
  }
  async function loadHistory(){
    if(!active||!selected||historyLoading)return;
    const revision=historyRevision;
    const query=historyCursor===null?'':'?beforeId='+encodeURIComponent(historyCursor);
    historyLoading=true;historyStatus.textContent='Đang tải lịch sử…';sync();
    try{
      const page=await request('/auth/users/'+encodeURIComponent(selected.id)+'/permission-history'+query);
      if(revision!==historyRevision)return;
      if(!Array.isArray(page?.items)||(page.nextBeforeId!==null&&!Number.isSafeInteger(page.nextBeforeId)))
        throw Error('Phản hồi lịch sử không hợp lệ.');
      for(const item of page.items){
        const row=node(historyBody,'tr');
        node(row,'td',new Date(item.occurredAt).toLocaleString('vi-VN'));
        node(row,'td',items.find(account=>account.id===item.actorId)?.username??`#${item.actorId}`);
        node(row,'td',item.eventType==='initial'?'Cấp quyền ban đầu':'Thay đổi quyền');
        node(row,'td',describePermissions(item.afterPermissions,item.beforePermissions));
        node(row,'td',describePermissions(item.beforePermissions,item.afterPermissions));
      }
      historyLoaded=true;
      historyCursor=page.nextBeforeId;
      historyTable.hidden=!historyBody.children.length;
      historyMore.hidden=historyCursor===null;
      historyStatus.textContent=historyTable.hidden?'Chưa có lịch sử phân quyền.':'';
    } catch(error){
      if(revision===historyRevision)historyStatus.textContent=error.message||'Không tải được lịch sử phân quyền.';
    } finally{
      if(revision===historyRevision){historyLoading=false;sync();}
    }
  }
  function render(){
    const list=get('account-users-body');list.replaceChildren();
    for(const item of items) {
      const row=node(list,'tr');
      for(const value of [item.username,item.role==='admin'?'Quản trị viên':'Vận hành',item.isActive?'Hoạt động':'Đã khóa',item.mustChangePassword?'Có':'Không',item.lastLoginAt?new Date(item.lastLoginAt).toLocaleString('vi-VN'):'—']) node(row,'td',value);
      const cell=node(row,'td');
      if(item.role==='operator'){
        const edit=node(cell,'button','Chỉnh sửa');edit.type='button';edit.className='secondary-button compact';
        edit.addEventListener('click',()=>{choose(item);message();});
      }else cell.textContent='—';
    }
    get('account-users-empty').hidden=items.length!==0;
  }
  async function load(preferredId){
    const token=generation;
    const data=await request('/auth/users');
    if(!active||token!==generation)return;
    if(!Array.isArray(data?.items))throw Error('Phản hồi danh sách tài khoản không hợp lệ.');
    items=data.items;render();choose(items.find(item=>item.id===preferredId&&item.role==='operator')??null);
  }
  async function run(work){
    if(!active||busy)return;
    const token=generation;busy=true;sync();message('Đang xử lý…');
    try{await work(token);if(active&&token===generation)message('Đã cập nhật danh sách tài khoản.');}
    catch(error){
      if(active&&token===generation){
        if(error.status===409){try{await load(selected?.id);}catch{}}
        if(active&&token===generation)message(error.status===409?'Tài khoản đã thay đổi. Hãy kiểm tra phiên bản mới và nhập lại thay đổi.':error.message||'Không hoàn tất được thao tác.',true);
      }
    }finally{if(active&&token===generation){busy=false;sync();}}
  }
  get('account-user-new').addEventListener('click',()=>{choose();message();});
  get('account-user-refresh').addEventListener('click',()=>void run(()=>load(selected?.id)));
  storeRestricted.addEventListener('change',sync);
  history.addEventListener('toggle',()=>{if(history.open&&!historyLoaded)void loadHistory();});
  historyMore.addEventListener('click',()=>void loadHistory());
  form.addEventListener('submit',event=>{
    event.preventDefault();
    if(!active||busy)return;
    const item=selected;
    const restricted=!item&&storeWorkspace&&storeRestricted.checked;
    const permissions=restricted?[]:normalizePermissions([...controls].filter(([,input])=>input.checked).map(([code])=>code));
    const payload=item?{expectedVersion:item.tokenVersion,permissions,isActive:enabled.checked}:
      {username:username.value.trim(),password:password.value,permissions,...(restricted?{placeRestricted:true}:{})};
    password.value='';
    void run(async token=>{
      const result=await request(item?'/auth/users/'+encodeURIComponent(item.id):'/auth/users',{method:'POST',body:JSON.stringify(payload)});
      if(active&&token===generation)await load(item?.id??(restricted?result?.item?.id:undefined));
    });
  });
  resetForm.addEventListener('submit',event=>{
    event.preventDefault();if(!active||busy||!selected)return;
    const item=selected, payload={expectedVersion:item.tokenVersion,password:resetPassword.value};
    resetPassword.value='';
    void run(async token=>{await request('/auth/users/'+encodeURIComponent(item.id)+'/reset-password',{method:'POST',body:JSON.stringify(payload)});if(active&&token===generation)await load(item.id);});
  });
  function invalidate(){
    generation++;active=false;busy=false;items=[];storeWorkspace=false;storeAccess.close();
    root.hidden=true;get('account-users-body').replaceChildren();choose();message();
  }
  return {
    open({storeWorkspace:enabled=false}={}){
      if(active)return;
      active=true;storeWorkspace=enabled;root.hidden=false;
      if(storeWorkspace)storeAccess.open();
      choose();void run(()=>load());
    },
    invalidate
  };
}
