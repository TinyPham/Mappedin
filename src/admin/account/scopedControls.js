import {can,panelAllowed} from './permissions.js';

const panelsByTitle = {
  'Hồ sơ địa điểm':'places','Đối tác và thương hiệu':'partner','Ưu đãi':'campaign','Dịch vụ':'service',
  'Đặt chỗ':'bookings','Nguồn kết nối':'providers','Thử nghiệm đối tác':'trial',
  'Hội viên và thông báo':'engagement','Báo cáo tương tác':'metrics','Cấu hình':'settings','Phát hành':'release'
};
const staticRules = Object.create(null);
function register(feature, actions, ids) {
  for (const id of ids.split(' ')) staticRules[id] = [feature,...actions];
}
register('kiosks',['create'],'kiosk-new');
register('assets',['edit'],'asset-library-append');
register('categories',['edit'],'category-planning-form category-planning-preview category-planning-apply');
register('floors',['edit'],'floor-planning-form floor-planning-preview floor-planning-apply');
register('assets',['edit'],'asset-library-derive-form asset-library-derive');
register('assets',['approve'],'asset-library-approve asset-library-reject');
register('releases',['create'],'release-create-form release-create');
register('releases',['approve'],'release-publish release-rollback release-review-form release-confirm release-resume');
register('models',['create'],'model-assets-upload-new model-templates-new');
register('models',['edit'],'model-assets-upload-revision model-templates-restore');
register('models',['approve'],'model-assets-approve model-assets-reject model-assets-publish-apply model-templates-publish-apply runtime-config-publish-apply');
register('models',['edit'],'model-assets-publish-preview model-assets-retention-lease model-templates-publish-preview runtime-config-publish-preview runtime-config-publication-restore-preview');
register('models',[],'runtime-config-read-published model-assets-retention-check');
register('runtime-settings',['edit'],'runtime-config-form runtime-config-preview runtime-config-save runtime-config-reset runtime-config-restore runtime-config-hierarchy-form runtime-config-hierarchy-review-draft runtime-config-hierarchy-read-published');
register('integrations',['edit'],'provider-preview provider-reset');
register('approvals',['approve'],'approval-confirm approval-schedule approval-run');
register('releases',[],'approval-refresh');
register('approvals',[],'approval-preview approval-audit');
register('places',['edit'],'place-content-form place-batch-preview place-batch-apply place-reconcile-preview place-reconcile-apply profile-registry-preview profile-registry-save');
const adminOnly = new Set(['release-preview-tools','release-preview-adopt','flight-demo-preview','flight-demo-reset','shadow-demo-compare','safety-demo-run','kiosk-demo-run','kiosk-demo-reset']);
const sharedControls = new Map([
  ['kiosk-save','kiosks'],['kiosk-admin-form','kiosks'],
  ['asset-library-upload','assets'],['asset-library-upload-form','assets'],
  ['model-templates-form','models'],['model-templates-preview','models'],['model-templates-apply','models']
]);
const commerce = {partner:'partners',campaign:'campaigns',service:'services'};
const readButtons = new Set(['Tìm','Trang trước','Trang sau','Tải lại','Đóng','Đóng hồ sơ','Xem nội dung','Mở bản đang phát hành','Tải lại mẫu','Làm mới trạng thái','Áp dụng bộ lọc','Lịch sử mô phỏng','Tải CSV mẫu','Hủy lưu trữ','Xem trạng thái']);
const adminAccess = session => session?.authenticated && !session.mustChangePassword && session.role==='admin';
const canWrite = (session,feature,action) => (action==='create'||action==='edit') && can(session,feature,action);
const canImportPlaces = session => can(session,'places','create')||can(session,'places','edit');
const canWritePlace = (session,action) => canWrite(session,'places',action)&&can(session,'runtime-settings');
const canRetryAsset = (session,action) => ['create','edit','approve'].includes(action)&&can(session,'assets',action);
const submitSelector = 'button[type="submit"],input[type="submit"]';
const controlLabel = element => (element.matches('input') ? element.value : element.textContent).trim();

export function controlAllowed(session,id,panel='',label='',{action,assetAction}={}) {
  if(adminAccess(session)) return true;
  if(adminOnly.has(id)) return false;
  if(id==='asset-library-retry')return canRetryAsset(session,action);
  if(id==='approval-refresh')return can(session,'approvals')&&can(session,'releases');
  if(sharedControls.has(id))return canWrite(session,sharedControls.get(id),action);
  const rule=staticRules[id];
  if(rule)return can(session,...rule);
  if(!panel)return true;
  if(!panelAllowed(session,panel))return false;
  if(readButtons.has(label))return true;
  if(panel==='metrics'||panel==='bookings')return false;
  if(panel==='settings')return can(session,'runtime-settings','edit');
  if(panel==='providers'){
    if(label==='Lưu cấu hình')return canWrite(session,'integrations',action);
    if(['Áp dụng mapping','Xem trước mapping'].includes(label))return can(session,'integrations','edit');
    return false;
  }
  if(panel==='release'){
    if(['Tạo bản chờ duyệt','Tạo bản chờ duyệt cho cả ba kênh'].includes(label))return can(session,'releases','create');
    return ['Duyệt bản phát hành','Phát hành ngay','Lên lịch','Chuẩn bị khôi phục','Duyệt cả ba kênh','Phát hành cả ba kênh'].includes(label)
      &&can(session,'releases','approve');
  }
  if(panel==='campaign'&&['Gỡ khỏi các kênh','Cho phép hiển thị lại'].includes(label))return can(session,'campaigns','edit');
  if(panel==='partner'){
    if(label==='Đề xuất giờ hoạt động')return can(session,'approvals');
    if(label==='Gửi đề xuất')return can(session,'approvals','create');
    if(['Duyệt đề xuất','Yêu cầu chỉnh lại','Từ chối','Cập nhật bản nháp'].includes(label))return can(session,'approvals','approve');
  }
  if(panel==='service'){
    if(['Tạo mẫu','Dùng mẫu tạo dịch vụ mới'].includes(label))return can(session,'services','create');
    if(label==='Sửa mẫu')return can(session,'services','edit');
    if(['Lưu trữ mẫu','Xác nhận lưu trữ'].includes(label))return can(session,'services','delete');
    if(['Kiểm tra và xem trước','Lưu mẫu','Điền từ mẫu có sẵn'].includes(label))return canWrite(session,'services',action);
  }
  if(panel==='places'){
    if(label==='Tải ảnh lên')return canWritePlace(session,action)&&can(session,'assets','create');
    if(label==='Duyệt ảnh')return canWritePlace(session,action)&&can(session,'assets','approve');
    if(label==='Thử lại')return canWritePlace(session,action)&&canRetryAsset(session,assetAction);
    if(label==='Tải lại thư viện'||label.startsWith('Xem phiên bản '))return can(session,'assets');
    if(label==='Sửa hồ sơ')return can(session,'runtime-settings');
    if(label==='Thêm địa điểm')return canWritePlace(session,'create');
    if(['Xem trước tệp','Áp dụng vào bản nháp'].includes(label))return canImportPlaces(session);
    return canWritePlace(session,action);
  }
  if(!Object.hasOwn(commerce,panel))return false;
  if(label==='Chỉnh sửa')return can(session,'places');
  return canWrite(session,commerce[panel],action)&&can(session,'places');
}

export function createScopedControls({getSession,doc=document}) {
  const blocked = 'data-scope-blocked';
  const readonly = 'data-scope-readonly';
  const v3 = () => doc.getElementById('portal-v3-content');
  const activePanel = () => {
    const title=v3()?.querySelector('.portal-subnav [aria-current="page"]')?.textContent?.trim();
    return panelsByTitle[title]||'';
  };
  const setBlocked = (element,value) => {
    if(element.hasAttribute(blocked)!==value)element.toggleAttribute(blocked,value);
  };
  const context = element => ({
    action:element.closest('[data-scope-action]')?.dataset.scopeAction,
    assetAction:element.dataset.scopeAssetAction
  });
  function allowed(element) {
    const session=getSession();
    const root=v3();
    const scope=context(element);
    if(root?.contains(element)){
      if(element.matches('.gallery-editor details')){
        const title=element.querySelector('summary')?.textContent.trim();
        if(title==='Chọn từ thư viện ảnh')return can(session,'assets');
        if(title==='Tải ảnh mới lên')return canWritePlace(session,scope.action)&&can(session,'assets','create');
      }
      if(element.closest('.portal-subnav'))return panelAllowed(session,panelsByTitle[element.textContent.trim()]);
      if(element.matches('form')){
        const submit=element.querySelector(submitSelector);
        return !submit||controlAllowed(session,submit.id,activePanel(),controlLabel(submit),context(submit));
      }
      if(element.matches('button,input[type="submit"]'))return controlAllowed(session,element.id,activePanel(),controlLabel(element),scope);
      if(element.dataset.scopeEditor==='service-template')return canWrite(session,'services',scope.action);
      if(element.dataset.scopeEditor==='provider')return canWrite(session,'integrations',scope.action);
      if(element.dataset.scopeEditor==='provider-mapping')return can(session,'integrations','edit');
      if(element.dataset.scopeEditor==='place-import')return canImportPlaces(session);
    }
    if(element.matches('a[href*="/admin/place-management?panel="]')){
      return panelAllowed(session,new URL(element.href,doc.baseURI).searchParams.get('panel'));
    }
    if(element.id==='location-place-link')return can(session,'places');
    if(element.id==='btnSave')return adminAccess(session)||can(session,'places','edit');
    if(element.matches('#profile-registry-editor button, #place-batch-editor button, #place-reconcile button:not(#place-reconcile-open)'))return can(session,'places','edit');
    if(element.matches('#place-content-form button[type="submit"]'))return can(session,'places','edit');
    return controlAllowed(session,element.id,'','',scope);
  }
  function refresh(){
    const session=getSession();
    // Keep component-owned disabled/hidden state intact. The independent scope
    // markers remain effective when async view renders change those properties.
    for(const element of doc.querySelectorAll('[data-scope-editor],[data-scope-blocked],button,input[type="submit"],form,a,.gallery-editor details,#release-preview-tools')){
      if(element.matches('form,[data-scope-editor]')){
        const permit=allowed(element);
        element.toggleAttribute(readonly,!permit);
        for(const submit of element.querySelectorAll(submitSelector))setBlocked(submit,!permit||!allowed(submit));
      } else {
        const form=element.closest('form');
        const submit=element.matches(submitSelector);
        setBlocked(element,!allowed(element)||(submit&&form&&!allowed(form)));
      }
    }
    for(const selector of ['#profile-registry-editor','#place-batch-editor','#place-reconcile','#place-content-form']){
      const element=doc.querySelector(selector);
      if(element)element.toggleAttribute(readonly,!can(session,'places','edit'));
    }
  }
  function guard(event){
    const target=event.target;
    if(!target?.closest)return;
    const control=target.closest('button,a,form,input,select,textarea');
    if(!control)return;
    const form=control.closest('form');
    const prohibited=event.type==='submit'? !allowed(target)||(event.submitter&&!allowed(event.submitter)) :
      !allowed(control)||Boolean(control.closest('[data-scope-blocked]'))||
      (control.matches('input,select,textarea')&&Boolean(control.closest('[data-scope-readonly]'))&&control.type!=='hidden')||
      (control.matches(submitSelector)&&form&&!allowed(form));
    if(prohibited){event.preventDefault();event.stopImmediatePropagation();}
  }
  doc.addEventListener('click',guard,true);
  doc.addEventListener('submit',guard,true);
  doc.addEventListener('beforeinput',guard,true);
  doc.addEventListener('keydown',event=>{
    if(event.target?.matches('input,textarea,select')&&event.target.closest('[data-scope-readonly]')&&event.key!=='Tab')guard(event);
  },true);
  // Components update operation metadata when an editor or retry changes mode.
  const observer=new MutationObserver(refresh);
  observer.observe(doc.body,{childList:true,subtree:true,characterData:true,attributes:true,
    attributeFilter:['data-scope-action','data-scope-asset-action']});
  refresh();
  return {refresh};
}
