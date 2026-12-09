import {mountGalleryEditor} from './galleryEditor.js';
import {formatOpeningMoment,mountOpeningHoursEditor} from './openingHoursEditor.js';
import {mountCampaignEditor,mountPartnerEditor,placePicker} from './commerceEditor.js';
import {mountPlaceImport} from './placeImportView.js';
import {mountProviderView} from './providerView.js';
import {mountBookingView} from './bookingView.js';
import {mountPartnerAdmin,mountPartnerTrial} from './partnerView.js';
import {mountEngagementView} from './engagementView.js';
import {mountServiceTemplateView} from './serviceTemplateView.js';
import {SERVICE_PRESETS,applyServicePreset} from './servicePresets.js';
import {bindSelectAllChannels} from './channelSelection.js';

const panels={places:'Hồ sơ địa điểm',partner:'Đối tác và thương hiệu',campaign:'Ưu đãi',service:'Dịch vụ',bookings:'Đặt chỗ',
  providers:'Nguồn kết nối',trial:'Thử nghiệm đối tác',engagement:'Hội viên và thông báo',metrics:'Báo cáo tương tác',settings:'Cấu hình',release:'Phát hành'};
const channels={web:'Website',kiosk:'Kiosk',mobile:'Ứng dụng di động'};
const channelKeys=Object.keys(channels);
const channelOptions=[['all','Tất cả'],...Object.entries(channels)];
const channelPanels=new Set(['places','campaign','service','bookings','metrics','settings','release']);
const selectedChannels=channel=>channel==='all'?channelKeys:[channel];
const languageLabels={vi:'Tiếng Việt',en:'Tiếng Anh',zh:'Tiếng Trung',ja:'Tiếng Nhật',ko:'Tiếng Hàn'};
const releaseStates={candidate:'Chờ duyệt',approved:'Đã duyệt',scheduled:'Đã lên lịch',published:'Đã phát hành',superseded:'Hết hiệu lực'};
const admin='/admin/v3';

function el(parent,tag,value,className) {
  const node=document.createElement(tag);
  if(value!==undefined) node.textContent=value;
  if(className) node.className=className;
  parent.append(node);
  return node;
}
function button(parent,label,action,{primary=false,submit=false}={}) {
  const node=el(parent,'button',label,primary?'primary-button compact':'secondary-button compact');
  node.type=submit?'submit':'button';
  if(action) node.addEventListener('click',action);
  return node;
}
function field(parent,label,value='',{tag='input',type='text',options,required=false}={}) {
  const wrapper=el(parent,'label');
  el(wrapper,'span',label);
  const node=el(wrapper,tag);
  node.required=required;
  if(tag==='input') node.type=type;
  if(tag==='select') for(const [key,caption] of options) el(node,'option',caption).value=key;
  node.value=value??'';
  return node;
}
function check(parent,label,value) {
  const wrapper=el(parent,'label',undefined,'toggle-line');
  const control=el(wrapper,'input');control.type='checkbox';control.checked=Boolean(value);
  wrapper.append(label);
  return control;
}
function details(parent,title,open=false) {
  const section=el(parent,'details',undefined,'v3-details');section.open=open;
  el(section,'summary',title);
  return el(section,'div',undefined,'stack-form');
}
function split(value) {return value.split(/[,\n]/).map(word=>word.trim()).filter(Boolean);}
function href(parent,label,url) {
  const link=el(parent,'a',label,'secondary-link');link.href=url;link.target='_blank';link.rel='noopener';return link;
}

function repeatable(parent,title,initial,make) {
  const section=details(parent,title),rows=el(section,'div',undefined,'stack-form');
  const controls=new Map();
  function add(data={}) {
    const row=el(rows,'div',undefined,'form-grid two');
    controls.set(row,make(row,data));
    button(row,'Bỏ dòng',()=>{controls.delete(row);row.remove();});
  }
  initial.forEach(add);button(section,'Thêm dòng',()=>add());
  return ()=>[...controls.values()].map(read=>read());
}

function mountServiceEditor(parent,{value={},places=[]}={}) {
  const presetHost=el(parent,'div',undefined,'stack-form');
  const info=el(parent,'div',undefined,'form-grid two');
  const kind=field(info,'Mã loại dịch vụ',value.kind??'parking',{required:true});
  kind.pattern='[a-z][a-z0-9]*(?:-[a-z0-9]+)*';kind.maxLength=48;
  el(info,'p','Có thể dùng mã riêng cho loại dịch vụ chưa có mẫu.','field-help');
  const nameFields=details(parent,'Tên và mô tả theo ngôn ngữ',true);
  const translations=[...new Set([...Object.keys(languageLabels),...Object.keys(value.names??{})])].map(code=>{
    const row=el(nameFields,'div',undefined,'form-grid two');
    return {code,name:field(row,`Tên dịch vụ · ${languageLabels[code]??code}`,value.names?.[code]),
      description:field(row,`Mô tả · ${languageLabels[code]??code}`,value.descriptions?.[code],{tag:'textarea'})};
  });
  const selectedPlaces=placePicker(details(parent,'Liên kết địa điểm'),places,value.placeIds);
  const hotelHost=el(parent,'fieldset',undefined,'stack-form');
  el(hotelHost,'legend','Sảnh và tiện nghi khách sạn');
  const lobby=field(hotelHost,'Sảnh để chỉ đường','',{tag:'select',options:[['','Chưa chọn sảnh']]});
  const amenities=field(hotelHost,'Tiện nghi, mỗi dòng một mục',(value.hotel?.amenities??[]).join('\n'),{tag:'textarea'});
  amenities.rows=4;
  let lobbyOptionsLoaded=false;
  function syncServiceKind() {
    hotelHost.hidden=kind.value!=='hotel';
    if(hotelHost.hidden||lobbyOptionsLoaded)return;
    lobbyOptionsLoaded=true;
    for(const place of places) el(lobby,'option',[place.name,place.floorLabel].filter(Boolean).join(' · ')||place.id).value=place.id;
    lobby.value=value.hotel?.lobbyPlaceId??'';
  }
  kind.addEventListener('input',syncServiceKind);syncServiceKind();
  const enabled=check(parent,'Cho phép hiển thị sau phát hành',value.active??true);
  const channelFields=el(parent,'fieldset');el(channelFields,'legend','Kênh hiển thị');
  const allChannels=check(channelFields,'Tất cả',false);
  const channelControls=Object.entries(channels).map(([key,label])=>[key,check(channelFields,`Hiển thị trên ${label}`,value.channels?.includes(key)??key==='web')]);
  bindSelectAllChannels(allChannels,channelControls.map(([,input])=>input));
  const resourceTypes=[['building','Tòa nhà'],['floor','Tầng'],['zone','Khu vực'],['space','Ô đỗ'],['property','Cơ sở'],['room-type','Loại phòng'],['capacity','Nhóm sức chứa']];
  const resourcesHost=el(parent,'div');
  const mountResources=initial=>repeatable(resourcesHost,'Tầng, khu vực và tài nguyên',initial,(row,entry)=>{
    const key=field(row,'Mã tài nguyên',entry.key,{required:true}),label=field(row,'Tên hiển thị',entry.label,{required:true});
    const type=field(row,'Loại tài nguyên',entry.kind??'floor',{tag:'select',options:resourceTypes});
    const parentKey=field(row,'Mã tài nguyên cấp trên',entry.parentKey),floorId=field(row,'Floor ID',entry.floorId);
    const capacity=field(row,'Sức chứa thiết kế',entry.capacity,{type:'number'});capacity.min=0;
    const providerKey=field(row,'Mã nguồn kết nối',entry.externalRef?.providerKey),code=field(row,'Mã bên cung cấp',entry.externalRef?.code);
    const parkingFeatureTypes=['building','floor','zone','space'];
    const parkingFeatures=el(row,'fieldset');el(parkingFeatures,'legend','Tiện ích bãi đỗ');
    const evCharging=check(parkingFeatures,'Có trạm sạc xe điện',entry.parkingFeatures?.evCharging);
    const accessible=check(parkingFeatures,'Có chỗ đỗ tiếp cận',entry.parkingFeatures?.accessible);
    const toggleFeatures=()=>{parkingFeatures.hidden=kind.value!=='parking'||!parkingFeatureTypes.includes(type.value);};
    row.addEventListener('focusin',toggleFeatures);type.addEventListener('change',toggleFeatures);toggleFeatures();
    return ()=>({key:key.value,label:label.value,kind:type.value,parentKey:parentKey.value||undefined,floorId:floorId.value||undefined,
      capacity:capacity.value===''?undefined:capacity.valueAsNumber,externalRef:providerKey.value||code.value?{providerKey:providerKey.value,code:code.value}:undefined,
      parkingFeatures:kind.value==='parking'&&parkingFeatureTypes.includes(type.value)&&
        (evCharging.checked||accessible.checked||entry.parkingFeatures)
        ?{...(evCharging.checked||entry.parkingFeatures?.evCharging!==undefined?{evCharging:evCharging.checked}:{}),
          ...(accessible.checked||entry.parkingFeatures?.accessible!==undefined?{accessible:accessible.checked}:{})}:undefined});
  });
  let resources=mountResources(value.resources??[]);
  const actions=repeatable(parent,'Liên kết dịch vụ',value.actions??[],(row,entry)=>{
    const key=field(row,'Mã liên kết',entry.key,{required:true}),label=field(row,'Nhãn nút',entry.label,{required:true});
    const type=field(row,'Hành động',entry.kind??'website',{tag:'select',options:[['website','Mở website'],['external-booking','Mở trang đặt chỗ của đối tác']]});
    const url=field(row,'Địa chỉ HTTPS',entry.url,{type:'url',required:true});
    return ()=>({key:key.value,label:label.value,kind:type.value,url:url.value});
  });
  el(parent,'p','Chỉ thêm liên kết đặt chỗ HTTPS chính thức do đối tác cung cấp. Trạng thái đặt chỗ do đối tác xác nhận.','field-help');
  const dateDisplay=value=>value?new Date(Date.parse(value)+7*3600000).toISOString().slice(0,16):'';
  const readLocal=node=>node.value?new Date(`${node.value}:00+07:00`).toISOString():undefined;
  const offers=repeatable(parent,'Gói dịch vụ và giá tham khảo',value.offers??[],(row,entry)=>{
    const key=field(row,'Mã gói',entry.key,{required:true}),label=field(row,'Tên gói',entry.label,{required:true});
    const startsAt=field(row,'Bắt đầu (giờ Việt Nam)',dateDisplay(entry.startsAt),{type:'datetime-local'});
    const endsAt=field(row,'Kết thúc (giờ Việt Nam)',dateDisplay(entry.endsAt),{type:'datetime-local'});
    const amount=field(row,'Giá theo đơn vị nhỏ nhất của tiền tệ',entry.amountMinor,{type:'number'});amount.min=0;
    const currency=field(row,'Mã tiền tệ (VD: VND)',entry.currency);currency.maxLength=3;
    return ()=>({key:key.value,label:label.value,startsAt:readLocal(startsAt),endsAt:readLocal(endsAt),
      amountMinor:amount.value===''?undefined:amount.valueAsNumber,currency:currency.value||undefined});
  });
  const options=[['','Chọn mẫu'],...SERVICE_PRESETS.map(preset=>[preset.kind,preset.label])];
  const choice=field(presetHost,'Mẫu dịch vụ',SERVICE_PRESETS.some(preset=>preset.kind===value.kind)?value.kind:'',{tag:'select',options});
  const includeResources=check(presetHost,'Thêm khung tài nguyên nếu danh sách đang trống',false);
  const hint=el(presetHost,'p',undefined,'field-help');
  const status=el(presetHost,'p',undefined,'field-help');status.setAttribute('role','status');
  const vietnamese=translations.find(entry=>entry.code==='vi').name;
  const apply=button(presetHost,'Áp dụng mẫu',()=>{
    if(!choice.value) return;
    const existingResources=resources();
    const updated=applyServicePreset({kind:kind.value,names:{vi:vietnamese.value},resources:existingResources},choice.value,
      {includeResources:includeResources.checked});
    kind.value=updated.kind;
    syncServiceKind();
    vietnamese.value=updated.names.vi;
    if(updated.resources!==existingResources) {
      resourcesHost.replaceChildren();
      resources=mountResources(updated.resources);
      resourcesHost.querySelector('details').open=true;
    }
    status.textContent=includeResources.checked&&existingResources.length
      ?'Đã áp dụng mẫu và giữ danh sách tài nguyên hiện có.':'Đã áp dụng mẫu.';
  });
  const showHint=()=>{
    const preset=SERVICE_PRESETS.find(entry=>entry.kind===choice.value);
    hint.textContent=preset?.resourceHint??'';
    includeResources.disabled=apply.disabled=!preset;
    status.textContent='';
  };
  choice.addEventListener('change',showHint);showHint();
  const localizedFrom=field=>Object.fromEntries(translations.filter(entry=>entry[field].value.trim()).map(entry=>[entry.code,entry[field].value]));
  return {getValue:()=>{
    const placeIds=selectedPlaces(),data={kind:kind.value,names:localizedFrom('name'),descriptions:localizedFrom('description'),placeIds,
      channels:channelControls.filter(([,input])=>input.checked).map(([key])=>key),active:enabled.checked,resources:resources(),actions:actions(),offers:offers()};
    if(kind.value!=='hotel')return data;
    if(lobby.value&&!placeIds.includes(lobby.value))placeIds.push(lobby.value);
    return {...data,hotel:{amenities:amenities.value.split(/\r?\n/).map(label=>label.trim()).filter(Boolean),
      ...(lobby.value&&{lobbyPlaceId:lobby.value})}};
  }};
}

export function createPortalV3View({root,request,navigate=(_panel,_channel)=>{}}) {
  let state=null,sequence=0,disposeEditor=()=>{};
  const get=(path)=>request(`${admin}${path}`);
  const post=(path,data)=>request(`${admin}${path}`,{method:'POST',body:JSON.stringify(data)});
  function closeEditor(){disposeEditor();disposeEditor=()=>{};}
  function invalidate(){sequence++;closeEditor();state=null;root.replaceChildren();}

  function message(node,value,error=false){node.textContent=value;node.classList.toggle('error',error);}
  async function work(status,fn,node) {
    if(node?.disabled) return;
    if(node) node.disabled=true;
    message(status,'Đang xử lý…');
    try {await fn();if(status.textContent==='Đang xử lý…') message(status,'');}
    catch(error){message(status,error.message||'Không hoàn tất được thao tác.',true);}
    finally {if(node) node.disabled=false;}
  }
  const settings=()=>get(`/settings/${state.channel==='all'?'web':state.channel}`);
  function visitorUrl(placeId,channel) {
    const params=new URLSearchParams({site:state.site,channel});
    if(placeId) params.set('place',placeId);
    return `/viewer-v3?${params}`;
  }
  const enabledPanel=(key)=>Object.hasOwn(panels,key)&&(key!=='trial'||state.features.partnerTrial)
    &&(key!=='engagement'||state.features.engagementFixtures);
  function show(panel) {
    if(!state) return;
    if(!enabledPanel(panel)) panel='places';
    state.panel=panel;state.offset=0;
    const token=++sequence;
    closeEditor();root.replaceChildren();
    const nav=el(root,'nav',undefined,'portal-subnav v3-module-nav');nav.setAttribute('aria-label','Quản lý nội dung và phát hành');
    for(const [key,title] of Object.entries(panels)) {
      if(!enabledPanel(key))continue;
      const item=button(nav,title,()=>{if(key!==panel){navigate(key,state.channel);show(key);}});
      item.classList.toggle('active',key===panel);
      if(key===panel) item.setAttribute('aria-current','page');
    }
    const selectedTab=nav.querySelector('[aria-current="page"]');
    if(selectedTab&&nav.scrollWidth>nav.clientWidth) {
      nav.scrollLeft=selectedTab.getBoundingClientRect().left-nav.getBoundingClientRect().left;
    }
    const top=el(root,'div',undefined,'section-toolbar v3-channel-toolbar');
    el(top,'h2',panels[panel]);
    if(channelPanels.has(panel)) {
      const channel=field(top,'Kênh',state.channel,{tag:'select',options:channelOptions});
      channel.setAttribute('aria-label','Kênh');
      channel.addEventListener('change',()=>{
        state.channel=channel.value;
        navigate(panel,state.channel);show(panel);
      });
    } else if(panel==='partner'||panel==='providers') {
      el(top,'span','Dùng chung cho cả ba kênh','field-help');
    }
    const content=el(root,'article',undefined,'panel-card');
    const status=el(content,'p',undefined,'form-message');status.setAttribute('role','status');
    const area=el(content,'div',undefined,'stack-form');
    const alive=()=>token===sequence;
    if(panel==='places') showPlaces(area,status,alive);
    else if(panel==='partner'||panel==='campaign'||panel==='service') void work(status,()=>showCommerce(panel,area,status,alive));
    else if(panel==='metrics') void work(status,()=>showMetrics(area,status,alive));
    else if(panel==='providers') void work(status,()=>mountProviderView({area,request,status,alive,fixtures:state.features.fixtures!==false}));
    else if(panel==='bookings') {
      const disposers=selectedChannels(state.channel).map(channel=>{
        const host=el(area,'section',undefined,'stack-form');
        if(state.channel==='all') el(host,'h3',channels[channel]);
        return mountBookingView(el(host,'div'),{request,channel,fixtures:state.features.fixtures!==false});
      });
      disposeEditor=()=>disposers.forEach(dispose=>dispose());
    }
    else if(panel==='trial') void work(status,()=>showPartnerTrial(area,alive));
    else if(panel==='engagement') disposeEditor=mountEngagementView(area,{request});
    else if(panel==='settings') void work(status,()=>showSettings(area,status,alive));
    else void work(status,()=>showReleases(area,status,alive));
  }

  async function showPartnerTrial(area,alive) {
    const [partners,places]=await Promise.all([get('/entities/partner'),get('/places?picker=true')]);
    if(!alive())return;
    const review=mountPartnerAdmin(el(area,'div'),{request,partners:partners.items,places:places.items});
    const trial=mountPartnerTrial(details(area,'Xem phiên thử với phạm vi đối tác'));
    disposeEditor=()=>{review.dispose();trial.dispose();};
  }

  async function showMetrics(area,status,alive) {
    const target=state.channel;
    const filters=el(area,'form',undefined,'v3-toolbar v3-metrics-toolbar');
    const days=field(filters,'Kỳ báo cáo','30',{tag:'select',options:[['7','7 ngày'],['14','14 ngày'],['30','30 ngày']]});
    const detail=check(filters,'Chi tiết theo bản phát hành và đối tượng',false);
    const apply=button(filters,'Áp dụng bộ lọc',null,{submit:true});
    const csv=href(filters,'Tải báo cáo CSV','/api/admin/v3/metrics?format=csv');
    csv.classList.add('v3-metrics-export');
    el(area,'p','Lượt chia sẻ ẩn danh theo giờ Việt Nam. Lượt mở trang đối tác đo lượt giới thiệu.', 'field-help v3-metrics-note');
    const results=el(area,'div',undefined,'v3-metrics-results');
    const labels={search:'Tìm kiếm','place-open':'Mở địa điểm','campaign-impression':'Hiển thị ưu đãi','campaign-open':'Mở ưu đãi',
      'route-request':'Yêu cầu chỉ đường','booking-referral':'Mở trang đặt chỗ'};
    async function load() {
      const detailed=detail.checked,query=new URLSearchParams({days:days.value});
      if(target!=='all')query.set('channel',target);
      if(detailed)query.set('dimension','entity');
      const data=await get(`/metrics?${query}`);
      if(!alive())return;
      query.set('format','csv');csv.href=`/api/admin/v3/metrics?${query}`;
      results.replaceChildren();
      if(!data.items.length){el(results,'p','Chưa có lượt tương tác được chia sẻ.','empty-state');return;}
      const table=el(el(results,'div',undefined,'table-wrap'),'table');
      const heading=el(el(table,'thead'),'tr');
      for(const label of ['Ngày','Kênh','Thao tác','Số lượt',...(detailed?['Bản phát hành','Đối tượng']:[])]) el(heading,'th',label).scope='col';
      const rows=el(table,'tbody');
      for(const entry of data.items) {
        const row=el(rows,'tr');
        for(const value of [entry.day,channels[entry.channel],labels[entry.kind],entry.total,
          ...(detailed?[entry.releaseId??'—',entry.entityId??'—']:[])]) el(row,'td',value);
      }
    }
    filters.addEventListener('submit',event=>{event.preventDefault();void work(status,load,apply);});
    await load();
  }

  function showPlaces(area,status,alive) {
    const search=el(area,'form',undefined,'v3-toolbar');
    const query=field(search,'Tìm theo tên, mã hoặc từ khóa',state.query,{type:'search'});
    query.maxLength=160;
    button(search,'Tìm',null,{submit:true});
    const importer=el(area,'div');
    const list=el(area,'div',undefined,'stack-form');
    const form=el(area,'div');
    const add=button(search,'Thêm địa điểm',()=>void work(status,()=>openPlace(null,form,status,alive),add),{primary:true});
    let requestNumber=0;
    const load=async()=>{
      const current=++requestNumber;
      const params=new URLSearchParams({limit:'25',offset:String(state.offset)});
      if(state.query.trim()) params.set('q',state.query.trim());
      const data=await get(`/places?${params}`);
      if(!alive()||current!==requestNumber) return;
      list.replaceChildren();
      el(list,'p',`${data.total} địa điểm`,'field-help');
      const table=el(el(list,'div',undefined,'table-wrap'),'table');
      const header=el(el(table,'thead'),'tr');
      for(const title of ['Địa điểm','Tầng','Mã bản đồ','Mã nguồn','Phiên bản','']) el(header,'th',title);
      const body=el(table,'tbody');
      for(const place of data.items) {
        const row=el(body,'tr');
        el(row,'td',place.name||'Chưa đặt tên');el(row,'td',place.floorLabel||'—');
        el(row,'td',place.mappedinId||'—');el(row,'td',place.legacyAreaId??'—');
        el(row,'td',place.active?place.revision:'Ngừng hiển thị');
        const edit=button(el(row,'td'),'Sửa hồ sơ',()=>void work(status,()=>openPlace(place.id,form,status,alive),edit));
      }
      const footer=el(list,'div',undefined,'v3-toolbar');
      const previous=button(footer,'Trang trước',()=>{state.offset-=25;void work(status,load);});previous.disabled=state.offset===0;
      const next=button(footer,'Trang sau',()=>{state.offset+=25;void work(status,load);});next.disabled=state.offset+25>=data.total;
    };
    search.addEventListener('submit',event=>{event.preventDefault();state.query=query.value;state.offset=0;void work(status,load);});
    mountPlaceImport(importer,{request,onSaved:()=>{if(alive())void work(status,load);}});
    const focus=state.placeId;state.placeId=null;
    void work(status,async()=>{await load();if(focus&&alive())await openPlace(focus,form,status,alive);});
  }
  async function openPlace(id,parent,status,alive) {
    const [configuration,data,history]=await Promise.all([settings(),id?get(`/places/${id}`):null,id?get(`/history/place/${id}`):null]);
    if(!alive()) return;
    const place=data?.place??{names:{},descriptions:{},type:'poi',revision:0,active:true};
    const cfg=configuration.value;
    closeEditor();parent.replaceChildren();
    const form=el(parent,'form',undefined,'stack-form v3-edit-form');
    form.dataset.scopeAction=id?'edit':'create';
    el(form,'h3',id?(place.names.vi||'Chỉnh sửa hồ sơ'):'Địa điểm mới');
    if(id) el(form,'p',[`Place ID ${id}`,place.legacyAreaId?`Mã nguồn ${place.legacyAreaId}`:null,place.floorLabel,
      place.canNavigate?null:'Chưa có liên kết dẫn đường duy nhất'].filter(Boolean).join(' · '),'field-help');
    const info=details(form,'Thông tin chung',true), fields=el(info,'div',undefined,'form-grid two');
    const typeOptions=cfg.types.map(row=>[row.key,row.label]);
    if(!typeOptions.some(row=>row[0]===place.type)) typeOptions.push([place.type,place.type]);
    const type=field(fields,'Loại địa điểm',place.type,{tag:'select',options:typeOptions});
    const phone=field(fields,'Điện thoại',place.phone??'',{type:'tel'});
    const website=field(fields,'Website',place.website??'',{type:'url'});
    const synonyms=field(fields,'Từ khóa tìm kiếm, cách nhau bằng dấu phẩy',(place.synonyms??[]).join(', '));
    const codes=field(fields,'Mã tìm kiếm, cách nhau bằng dấu phẩy',(data?.draft?.codes??[]).join(', '));
    const active=check(info,'Cho phép hiển thị sau phát hành',place.active);
    const operation=check(info,'Địa điểm điều hướng khai thác',place.operational);
    if(place.operational&&!data?.draft?.operational) operation.disabled=true;
    const textParent=details(form,'Tên và mô tả theo ngôn ngữ',true);
    const textFields=[...new Set([...cfg.locales,...Object.keys(place.names)])].map(key=>{
      const row=el(textParent,'div',undefined,'form-grid two');
      const name=field(row,`Tên · ${languageLabels[key]??key}`,place.names[key]??'');name.maxLength=500;
      const description=field(row,`Mô tả · ${languageLabels[key]??key}`,place.descriptions[key]??'',{tag:'textarea'});
      description.maxLength=20000;
      return {key,name,description};
    });
    const custom=cfg.fields.length?details(form,'Trường theo loại địa điểm'):null;
    const extraFields=cfg.fields.map(def=>{
      const row=el(custom,'div');
      const value=place.extras?.[def.key];
      const input=def.kind==='boolean'?field(row,def.label,value==null?'':String(value),{tag:'select',options:[['','Chưa nhập'],['true','Có'],['false','Không']]})
        :field(row,def.label,value??'',{type:def.kind==='number'?'number':def.kind==='link'?'url':'text'});
      if(def.kind==='number') input.step='any';
      return {def,row,input};
    });
    const showApplicable=()=>extraFields.forEach(({def,row,input})=>{row.hidden=def.types.length>0&&!def.types.includes(type.value);input.disabled=row.hidden;});
    type.addEventListener('change',showApplicable);showApplicable();
    const hoursParent=details(form,'Giờ hoạt động');
    if(place.legacyHours) el(hoursParent,'p',`Giờ hiện có: ${place.legacyHours}`,'field-help');
    const hours=mountOpeningHoursEditor(el(hoursParent,'div'),{schedule:place.schedule??null});
    const gallery=mountGalleryEditor(details(form,'Thư viện ảnh'),{items:place.gallery??[],locale:'vi'});
    disposeEditor=()=>{hours.dispose?.();gallery.dispose?.();};
    if(history?.items.length) {
      const list=el(details(form,'Lịch sử chỉnh sửa'),'ul');
      for(const entry of history.items) el(list,'li',`Phiên bản ${entry.revision} · ${entry.actor} · ${new Date(entry.occurredAt).toLocaleString('vi-VN')}`);
    }
    const actions=el(form,'div',undefined,'v3-toolbar');
    const save=button(actions,'Lưu bản nháp',null,{primary:true,submit:true});
    if(id) for(const channel of selectedChannels(state.channel)) {
      const label=state.channel==='all'?`Mở bản đang phát hành · ${channels[channel]}`:'Mở bản đang phát hành';
      href(actions,label,visitorUrl(id,channel));
    }
    button(actions,'Đóng hồ sơ',()=>{closeEditor();parent.replaceChildren();});
    form.addEventListener('submit',event=>{
      event.preventDefault();
      void work(status,async()=>{
        const names=Object.fromEntries(textFields.filter(({key,name})=>name.value.trim()!==(place.names[key]??'')).map(({key,name})=>[key,name.value.trim()||null]));
        const descriptions=Object.fromEntries(textFields.filter(({key,description})=>description.value.trim()!==(place.descriptions[key]??'')).map(({key,description})=>[key,description.value.trim()||null]));
        const extras={...place.extras};
        for(const {def,input} of extraFields.filter(entry=>!entry.input.disabled)) {
          const raw=input.value.trim();
          extras[def.key]=raw===''?null:def.kind==='boolean'?raw==='true':def.kind==='number'?input.valueAsNumber:raw;
        }
        const value={names,descriptions,type:type.value,phone:phone.value.trim()||null,website:website.value.trim()||null,
          active:active.checked,operational:operation.checked,synonyms:split(synonyms.value),codes:split(codes.value),extras,
          gallery:gallery.getValue(),schedule:hours.getValue()};
        const saved=await post('/entities/place',{id,expectedRevision:place.revision,sourceHash:data?.sourceHash,value});
        if(alive()){await openPlace(saved.id,parent,status,alive);message(status,`Đã lưu bản nháp phiên bản ${saved.revision}.`);}
      },save);
    });
    form.scrollIntoView?.({block:'nearest'});
  }

  async function showCommerce(kind,area,status,alive) {
    const target=state.channel;
    const hasTargets=kind==='service'||kind==='campaign';
    const [data,picker]=await Promise.all([get(`/entities/${kind}`),get('/places?picker=true')]);
    if(!alive()) return;
    const editor=el(area,'div');
    const list=el(area,'div',undefined,'stack-form');
    const caption=panels[kind].toLowerCase();
    function open(record,defaults) {
      editor.replaceChildren();
      const form=el(editor,'form',undefined,'stack-form v3-edit-form');
      form.dataset.scopeAction=record?'edit':'create';
      el(form,'h3',record?(record.value.name??record.value.names?.vi??record.id):`Thêm ${caption}`);
      const mount=kind==='partner'?mountPartnerEditor:kind==='campaign'?mountCampaignEditor:mountServiceEditor;
      let value=record?.value??defaults;
      if(hasTargets&&(target==='all'||!record)) {
        value={...value,channels:selectedChannels(target)};
      }
      if(hasTargets&&target==='all') el(form,'p','Đã chọn Website, Kiosk và Ứng dụng di động cho bản nháp.','field-help');
      const instance=mount(el(form,'div'),{value,places:picker.items});
      const actions=el(form,'div',undefined,'v3-toolbar');
      const save=button(actions,'Lưu bản nháp',null,{primary:true,submit:true});
      button(actions,'Đóng',()=>editor.replaceChildren());
      if(kind==='campaign'&&record) {
        for(const [value,label] of [[true,'Gỡ khỏi các kênh'],[false,'Cho phép hiển thị lại']]) {
          const suppress=button(actions,label,()=>void work(status,async()=>{
            await post(`/campaigns/${record.id}/suppression`,{suppressed:value});
            message(status,value?'Đã gỡ ưu đãi khỏi các kênh.':'Đã bỏ chặn ưu đãi.');
          },suppress));
        }
      }
      if(kind==='partner'&&record) {
        const proposalHost=el(editor,'div');
        const openProposals=button(actions,'Đề xuất giờ hoạt động',()=>void work(status,()=>showHoursProposals(proposalHost,record,picker.items,status,alive),openProposals));
      }
      form.addEventListener('submit',event=>{
        event.preventDefault();
        void work(status,async()=>{
          await post(`/entities/${kind}`,{id:record?.id??null,expectedRevision:record?.revision??0,value:instance.getValue()});
          if(alive()) show(kind);
        },save);
      });
    }
    button(list,`Thêm ${caption}`,()=>open(null),{primary:true}).dataset.scopeAction='create';
    if(kind==='service') {
      const templates=mountServiceTemplateView(details(area,'Mẫu dịch vụ dùng lại'),{request,alive,onUse:value=>{
        if(alive()){open(null,value);editor.scrollIntoView?.({block:'nearest'});}
      }});
      disposeEditor=()=>templates.dispose();
    }
    const rows=hasTargets&&target!=='all'?data.items.filter(row=>row.value.channels?.includes(target)):data.items;
    if(!rows.length) el(list,'p',`Chưa có ${caption}.`,'empty-state');
    for(const row of rows) {
      const line=el(list,'div',undefined,'v3-toolbar');
      el(line,'strong',row.value.name??row.value.names?.vi??Object.values(row.value.names??{})[0]??row.id);
      el(line,'span',`Phiên bản ${row.revision}`,'field-help');
      if(hasTargets) el(line,'span',(row.value.channels??[]).map(key=>channels[key]).filter(Boolean).join(' · '),'field-help');
      button(line,'Chỉnh sửa',()=>open(row));
    }
  }

  async function showHoursProposals(host,partner,places,status,alive) {
    const result=await get(`/place-proposals?${new URLSearchParams({partnerId:partner.id})}`);
    if(!alive()||!host.isConnected)return;
    host.replaceChildren();
    const area=el(host,'section',undefined,'stack-form v3-edit-form');
    el(area,'h3','Đề xuất giờ hoạt động');
    el(area,'p','Nhân viên ghi nhận thay mặt đối tác. Đề xuất được duyệt sẽ cập nhật bản nháp hồ sơ.', 'field-help');
    const labels=new Map(places.map(place=>[place.id,place.name||place.id]));
    const permitted=partner.value.placeIds.filter(id=>labels.has(id));
    if(partner.value.active&&permitted.length) {
      const form=el(area,'form',undefined,'stack-form');
      const place=field(form,'Địa điểm đề xuất',permitted[0],{tag:'select',options:permitted.map(id=>[id,labels.get(id)])});
      const editor=mountOpeningHoursEditor(el(form,'div'));
      const send=button(form,'Gửi đề xuất',null,{primary:true,submit:true});
      form.addEventListener('submit',event=>{
        event.preventDefault();
        void work(status,async()=>{
          await post('/place-proposals',{partnerId:partner.id,placeId:place.value,schedule:editor.getValue()});
          editor.dispose?.();await showHoursProposals(host,partner,places,status,alive);
        },send);
      });
    }
    const states={submitted:'Chờ duyệt',approved:'Đã duyệt',applied:'Đã áp dụng vào bản nháp',rejected:'Đã từ chối','changes-requested':'Yêu cầu chỉnh lại'};
    const week={mon:'Thứ hai',tue:'Thứ ba',wed:'Thứ tư',thu:'Thứ năm',fri:'Thứ sáu',sat:'Thứ bảy',sun:'Chủ nhật'};
    function scheduleLines(value) {
      if(!value)return ['Dùng thông tin giờ hiện có'];
      return [...(value.startsAt?[`Khai trương từ ${formatOpeningMoment(value.startsAt)} (giờ Việt Nam)`]:[]),
        ...Object.entries(value.weekly).map(([key,ranges])=>`${week[key]} · ${ranges.map(x=>`${x.open}–${x.close}`).join(', ')}`),
        ...(value.exceptions??[]).map(x=>`${x.date} · ${x.closed?'Đóng cửa':x.intervals.map(r=>`${r.open}–${r.close}`).join(', ')}`),
        ...(value.temporaryClosures??[]).map(x=>`Đóng tạm ${formatOpeningMoment(x.startAt)}–${formatOpeningMoment(x.endAt)}`)];
    }
    for(const row of result.items) {
      const {proposal,payload}=row;
      const card=details(area,`${labels.get(proposal.target.placeId)??proposal.target.placeId} · ${states[proposal.state]??proposal.state}`);
      el(card,'p',`Người gửi ${proposal.authorId} · Phiên bản hồ sơ ${proposal.baseRevision}`,'field-help');
      const comparison=el(card,'div',undefined,'form-grid two');
      for(const [title,value] of [['Lịch hiện tại',payload.before],['Lịch đề xuất',payload.schedule]]) {
        const box=el(comparison,'div');el(box,'h4',title);const lines=el(box,'ul');
        for(const line of scheduleLines(value))el(lines,'li',line);
      }
      const controls=el(card,'div',undefined,'v3-toolbar');
      const allowed=proposal.state==='submitted'?[['approve','Duyệt đề xuất'],['request-changes','Yêu cầu chỉnh lại'],['reject','Từ chối']]:
        proposal.state==='approved'?[['apply','Cập nhật bản nháp']]:[];
      for(const [action,title] of allowed) {
        const trigger=button(controls,title,()=>void work(status,async()=>{
          await post(`/place-proposals/${proposal.id}/${action}`,{expectedRevision:proposal.revision});
          await showHoursProposals(host,partner,places,status,alive);
        },trigger));
      }
    }
  }

  async function showSettings(area,status,alive) {
    const all=state.channel==='all',path=all?'/settings/web?scope=all':`/settings/${state.channel}`;
    const current=await get(path);if(!alive()) return;
    const value=current.value;
    const form=el(area,'form',undefined,'stack-form');
    if(all) el(form,'p','Lưu cấu hình vào bản nháp của Website, Kiosk và Ứng dụng di động. Từng kênh được duyệt và phát hành riêng.','field-help');
    if(current.mixed) {
      el(form,'p','Các kênh đang có cấu hình khác nhau. Các ô bên dưới lấy giá trị Website làm điểm bắt đầu.','field-help');
      const list=el(form,'ul');
      for(const entry of current.channelValues)
        el(list,'li',`${channels[entry.channel]} · ${entry.galleryIntervalSeconds} giây · Ưu đãi ${entry.commercial?'bật':'tắt'}`);
    }
    const galleryInterval=field(form,'Thời gian tự chuyển ảnh (giây)',value.galleryIntervalSeconds,{type:'number',required:true});
    galleryInterval.min=3;galleryInterval.max=60;
    const commercial=check(form,all?'Cho phép hiện ưu đãi trên cả ba kênh':'Cho phép hiện ưu đãi ở kênh này',value.commercial);
    const confirmMixed=current.mixed?check(form,'Xác nhận áp dụng thời gian chuyển ảnh và hiển thị ưu đãi cho cả ba kênh',false):null;
    if(confirmMixed) confirmMixed.required=true;
    el(form,'p','Ngôn ngữ, loại địa điểm, trường tùy chỉnh và từ đồng nghĩa dùng chung cho các kênh.','field-help');
    const locales=field(form,'Mã ngôn ngữ, cách nhau bằng dấu phẩy',value.locales.join(', '),{required:true});
    const group=(title,initial,make)=>repeatable(form,title,initial,make);
    const types=group('Loại địa điểm',value.types,(row,entry)=>{
      const key=field(row,'Mã loại',entry.key,{required:true}),label=field(row,'Tên hiển thị',entry.label,{required:true});
      return ()=>({key:key.value,label:label.value});
    });
    const fields=group('Trường tùy chỉnh',value.fields,(row,entry)=>{
      const key=field(row,'Mã trường',entry.key,{required:true}),label=field(row,'Tên hiển thị',entry.label,{required:true});
      const kind=field(row,'Kiểu dữ liệu',entry.kind??'text',{tag:'select',options:[['text','Văn bản'],['number','Số'],['boolean','Có hoặc không'],['link','Đường dẫn']]});
      const kinds=field(row,'Mã loại áp dụng, để trống cho mọi loại',(entry.types??[]).join(', '));
      const required=check(row,'Bắt buộc',entry.required),publicField=check(row,'Hiển thị công khai',entry.public);
      return ()=>({key:key.value,label:label.value,kind:kind.value,types:split(kinds.value),required:required.checked,public:publicField.checked});
    });
    const synonyms=group('Từ đồng nghĩa trong tìm kiếm',value.synonyms,(row,entry)=>{
      const term=field(row,'Từ khóa chính',entry.term,{required:true}),aliases=field(row,'Các cách gọi khác',(entry.aliases??[]).join(', '),{required:true});
      return ()=>({term:term.value,aliases:split(aliases.value)});
    });
    const save=button(form,'Lưu cấu hình',null,{submit:true,primary:true});
    form.addEventListener('submit',event=>{
      event.preventDefault();
      void work(status,async()=>{
        await post(path,{expectedRevision:current.revision,...(confirmMixed&&{overwriteMixed:confirmMixed.checked}),value:{types:types(),fields:fields(),synonyms:synonyms(),
          locales:split(locales.value),galleryIntervalSeconds:galleryInterval.valueAsNumber,commercial:commercial.checked}});
        if(alive()) show('settings');
      },save);
    });
  }

  async function showReleases(area,status,alive) {
    const targets=selectedChannels(state.channel);
    const groups=await Promise.all(targets.map(async target=>({
      target,data:await get(`/releases?channel=${target}`)
    })));
    if(!alive()) return;
    if(state.channel==='all') {
      renderAllReleaseControls(area,status,alive,groups);
      for(const {target,data} of groups) {
        const section=el(area,'section',undefined,'stack-form');
        el(section,'h3',channels[target]);
        renderChannelReleases(section,status,alive,target,data,false);
      }
      return;
    }
    const [{target,data}]=groups;
    renderChannelReleases(area,status,alive,target,data,true);
  }

  function renderAllReleaseControls(area,status,alive,groups) {
    const prepare=el(area,'form',undefined,'v3-toolbar');
    const label=field(prepare,'Tên bản phát hành','',{required:true});label.maxLength=200;
    const create=button(prepare,'Tạo bản chờ duyệt cho cả ba kênh',null,{primary:true,submit:true});
    prepare.addEventListener('submit',event=>{
      event.preventDefault();
      void work(status,async()=>{
        const expectedRevisions=Object.fromEntries(groups.map(({target,data})=>[target,data.head.revision]));
        await post('/releases',{channel:'all',label:label.value,expectedRevisions});
        if(alive()) show('release');
      },create);
    });

    for(const [action,requiredState,title] of [
      ['approve','candidate','Duyệt cả ba kênh'],
      ['publish','approved','Phát hành cả ba kênh']
    ]) {
      const eligible=groups.map(({target,data})=>({
        target, rows:data.releases.filter(row=>!row.restoredFrom&&row.state===requiredState&&row.expectedRevision===data.head.revision)
      }));
      if(!eligible.every(({rows})=>rows.length)) continue;
      const form=el(area,'form',undefined,'v3-toolbar');
      el(form,'h3',title);
      const choices=eligible.map(({target,rows})=>{
        const control=field(form,channels[target],'',{tag:'select',required:true,
          options:[['','Chọn bản phát hành'],...rows.map(row=>[row.id,`${row.label} · ${row.id.slice(0,8)}`])]});
        return {control,rows};
      });
      const apply=button(form,title,null,{primary:action==='publish',submit:true});
      form.addEventListener('submit',event=>{
        event.preventDefault();
        void work(status,async()=>{
          const releases=choices.map(({control,rows})=>rows.find(row=>row.id===control.value));
          if(releases.some(row=>!row)) throw Error('Chọn một bản phát hành cho mỗi kênh.');
          const targets=releases.map(({id,digest})=>({id,digest}));
          const [first]=targets;
          await post(`/releases/${first.id}/${action}`,{digest:first.digest,targets});
          if(alive()) show('release');
        },apply);
      });
    }
  }

  function renderChannelReleases(area,status,alive,target,data,canPrepare) {
    const bar=el(area,'div',undefined,'v3-toolbar');
    el(bar,'p',data.head.releaseId?`Phiên bản đang sử dụng: ${data.head.revision}`:'Chưa có bản phát hành.');
    href(bar,`Mở ${channels[target]}`,visitorUrl(null,target));
    if(target==='web') href(bar,'Xem trước bản đồ 3D',`/map-v3?${new URLSearchParams({portalContent:'v3',portalSite:state.site})}`);
    if(canPrepare) {
      const prepare=el(area,'form',undefined,'v3-toolbar');
      const label=field(prepare,'Tên bản phát hành','',{required:true});label.maxLength=200;
      const create=button(prepare,'Tạo bản chờ duyệt',null,{primary:true,submit:true});
      prepare.addEventListener('submit',event=>{
        event.preventDefault();
        void work(status,async()=>{
          await post('/releases',{channel:target,label:label.value,expectedRevision:data.head.revision});
          if(alive()) show('release');
        },create);
      });
    }
    const preview=el(area,'div',undefined,'stack-form');
    const showRelease=async row=>{
      const snapshot=await get(`/releases/${row.id}`);if(!alive()) return;
      preview.replaceChildren();
      el(preview,'h3',row.label);el(preview,'p',`Mã kiểm tra ${row.digest}`,'field-help');
      const {places,partners,campaigns,assets,services=0}=snapshot.counts;
      el(preview,'p',`${places} địa điểm · ${partners} đối tác · ${campaigns} ưu đãi · ${services} dịch vụ · ${assets} ảnh`);
      for(const item of [...snapshot.changedPlaces,...snapshot.campaigns].slice(0,40)) el(preview,'p',`${item.name??item.id} · phiên bản ${item.revision}`,'field-help');
    };
    const table=el(el(area,'div',undefined,'table-wrap'),'table');
    const head=el(el(table,'thead'),'tr');
    for(const title of ['Bản phát hành','Trạng thái','Người tạo','Người duyệt','Thao tác']) el(head,'th',title);
    const rows=el(table,'tbody');
    for(const row of data.releases) {
      const tr=el(rows,'tr');el(tr,'td',row.label);
      el(tr,'td',row.id===data.head.releaseId?'Đang sử dụng':releaseStates[row.state]??row.state);
      el(tr,'td',row.createdBy);el(tr,'td',row.reviewedBy??'—');
      const actions=el(el(tr,'td'),'div',undefined,'v3-toolbar');
      button(actions,'Xem nội dung',()=>void work(status,()=>showRelease(row)));
      const send=async(action,fields={})=>{
        await post(`/releases/${row.id}/${action}`,{digest:row.digest,...fields});
        if(alive())show('release');
      };
      if(row.state==='candidate') {
        const approve=button(actions,'Duyệt bản phát hành',()=>void work(status,()=>send('approve'),approve));
      }
      if(row.state==='approved') {
        const publish=button(actions,'Phát hành ngay',()=>void work(status,()=>send('publish'),publish),{primary:true});
        const when=field(actions,'Giờ phát hành (giờ Việt Nam)','',{type:'datetime-local'});
        const schedule=button(actions,'Lên lịch',()=>void work(status,async()=>{
          if(!when.value)throw Error('Chọn ngày và giờ phát hành.');
          await send('schedule',{runAt:new Date(`${when.value}:00+07:00`).toISOString()});
        },schedule));
      }
      if(row.state==='scheduled'&&row.runAt) el(actions,'span',new Date(row.runAt).toLocaleString('vi-VN',{timeZone:'Asia/Ho_Chi_Minh'}));
      if(row.state==='published'&&row.id!==data.head.releaseId) {
        const restore=button(actions,'Chuẩn bị khôi phục',()=>void work(status,async()=>{
          await post('/releases',{channel:target,label:`Khôi phục ${row.label}`.slice(0,200),expectedRevision:data.head.revision,restoreId:row.id});
          if(alive()) show('release');
        },restore));
      }
    }
  }
  return {
    /** @param {{site?:string,query?:string,placeId?:string|null,panel?:string,channel?:string,features?:{partnerTrial?:boolean,engagementFixtures?:boolean,fixtures?:boolean}}} [options] */
    open({site,query='',placeId=null,panel='places',channel='web',features={}}={}) {
      state={site,query,placeId,panel,features,channel:channel==='all'||Object.hasOwn(channels,channel)?channel:'web',offset:0};show(panel);
  },invalidate};
}
