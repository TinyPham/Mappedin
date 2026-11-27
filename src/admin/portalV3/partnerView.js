import {mountOpeningHoursEditor} from './openingHoursEditor.js';
import {mountCampaignEditor} from './commerceEditor.js';

const kinds={'opening-hours':'Giờ mở cửa',description:'Mô tả',gallery:'Thư viện ảnh',campaign:'Chiến dịch ưu đãi'};
const states={draft:'Bản nháp',submitted:'Chờ duyệt','changes-requested':'Yêu cầu sửa',approved:'Đã duyệt',scheduled:'Đã hẹn giờ',rejected:'Từ chối',applied:'Đã áp dụng'};
function el(parent,tag,value) {
  const node=parent.ownerDocument.createElement(tag);
  if(value!==undefined) node.textContent=value;
  parent.append(node);return node;
}
function field(parent,label,tag='input',value='') {
  const wrapper=el(parent,'label');el(wrapper,'span',label);
  const control=el(wrapper,tag);control.value=value??'';return control;
}
function button(parent,label,action) {
  const control=el(parent,'button',label);control.type='button';control.className='secondary-button compact';
  control.addEventListener('click',action);return control;
}
function message(parent) {
  const node=el(parent,'p');node.className='form-message';node.setAttribute('role','status');return node;
}
async function work(status,control,fn) {
  if(control?.disabled) return;
  if(control) control.disabled=true;
  status.textContent='Đang xử lý…';status.classList.remove('error');
  try {await fn();if(status.textContent==='Đang xử lý…') status.textContent='';}
  catch(error) {status.textContent=error.message||'Không hoàn tất được thao tác.';status.classList.add('error');}
  finally {if(control) control.disabled=false;}
}
function select(parent,label,choices) {
  const node=field(parent,label,'select');
  for(const [value,caption] of choices) el(node,'option',caption).value=value;
  return node;
}
function descriptionEditor(host,baseline,patch) {
  const initial={...baseline,...patch};
  const locales=[...new Set(['vi','en','zh','ja','ko',...Object.keys(initial)])];
  const entries=locales.map(locale=>{
    const control=field(host,'Mô tả · '+locale,'textarea',initial?.[locale]);
    return {locale,control};
  });
  return {getValue:()=>Object.fromEntries(entries.map(({locale,control})=>[locale,control.value.trim()||null])
      .filter(([locale,value])=>value!==(baseline?.[locale]?.trim()||null)))};
}
function galleryEditor(host,initial,assetIds) {
  const rows=el(host,'div');const entries=new Map();
  function add(item={}) {
    const row=el(rows,'fieldset');el(row,'legend','Ảnh');
    const asset=select(row,'Tài nguyên',[['','Chọn tài nguyên'],...assetIds.map(id=>[id,id])]);asset.value=item.assetId??'';
    const revision=field(row,'Phiên bản','input',item.revision??1);revision.type='number';revision.min=1;
    const cover=field(row,'Ảnh bìa');cover.type='checkbox';cover.checked=Boolean(item.cover);
    const translations=[...new Set(['vi','en','zh','ja','ko',...Object.keys(item.alt??{}),...Object.keys(item.caption??{})])];
    const texts=translations.map(locale=>({locale,alt:field(row,'Văn bản thay thế · '+locale,'input',item.alt?.[locale]),
      caption:field(row,'Chú thích · '+locale,'input',item.caption?.[locale])}));
    entries.set(row,()=>{
      const alt=Object.fromEntries(texts.filter(t=>t.alt.value.trim()).map(t=>[t.locale,t.alt.value.trim()]));
      const caption=Object.fromEntries(texts.filter(t=>t.caption.value.trim()).map(t=>[t.locale,t.caption.value.trim()]));
      return {assetId:asset.value,revision:revision.valueAsNumber,cover:cover.checked,
        ...(Object.keys(alt).length?{alt}:{}),...(Object.keys(caption).length?{caption}:{})};
    });
    button(row,'Bỏ ảnh',()=>{entries.delete(row);row.remove();});
  }
  (initial??[]).forEach(item=>add(item));button(host,'Thêm ảnh',()=>add());
  return {getValue:()=>[...entries.values()].map(read=>read())};
}
function mountEditor(host,kind,place,assets,value) {
  if(kind==='opening-hours') return mountOpeningHoursEditor(host,{schedule:value===undefined?place.schedule:value});
  if(kind==='description') return descriptionEditor(host,place.descriptions,value);
  if(kind==='gallery') return galleryEditor(host,value??place.gallery,assets);
  const editor=mountCampaignEditor(host,{value:value??{placeIds:[place.id]},places:[{id:place.id,name:place.name}]});
  return {getValue:()=>({...editor.getValue(),placeIds:[place.id]})};
}
function proposalText(item) {
  const {proposal,payload}=item;
  return kinds[payload.kind]+' · '+(states[proposal.state]??proposal.state)+' · v'+proposal.revision;
}
function showValue(host,label,value) {
  el(host,'h5',label);
  if(value===undefined) el(host,'p','Không có dữ liệu để so sánh.');
  else if(value===null) el(host,'p','Chưa có nội dung.');
  else el(host,'pre',JSON.stringify(value,null,2));
}
const baseConflicts={BASE_CHANGED:'Bản nháp địa điểm đã đổi.',SOURCE_CHANGED:'Dữ liệu nền đã đổi.',PLACE_UNAVAILABLE:'Địa điểm không còn khả dụng.'};
function currentValue(kind,place) {
  if(kind==='description') return place.descriptions;
  if(kind==='opening-hours') return {schedule:place.schedule,legacyHours:place.legacyHours};
  if(kind==='gallery') return place.galleryEditable?place.gallery:undefined;
  return null;
}

/** Mount on a dedicated internal trial page, outside the admin navigation/auth shell. */
export function mountPartnerTrial(root,{fetcher=globalThis.fetch}={}) {
  let token='',generation=0,dispose=()=>{};
  root.replaceChildren();
  const login=el(root,'section');el(login,'h2','Cổng đối tác · Thử nghiệm nội bộ');
  el(login,'p','Nhập mã truy cập được quản trị viên cấp. Mã hết hạn sau 7 ngày.');
  const secret=field(login,'Mã truy cập');secret.type='password';secret.autocomplete='off';
  const status=message(login),content=el(root,'section');
  async function request(path='',body) {
    const response=await fetcher('/api/partner/v3/trial'+path,{method:body===undefined?'GET':'POST',
      credentials:'omit',cache:'no-store',headers:{Authorization:'Bearer '+token,...(body===undefined?{}:{'Content-Type':'application/json'})},
      ...(body===undefined?{}:{body:JSON.stringify(body)})});
    const result=await response.json();
    if(!response.ok) throw new Error(result.error??'Không truy cập được cổng đối tác.');
    return result;
  }
  function clear(){generation++;dispose();dispose=()=>{};content.replaceChildren();}
  async function refresh() {
    const current=++generation;
    const data=await request();if(current!==generation)return;
    dispose();dispose=()=>{};content.replaceChildren();
    const toolbar=el(content,'div');el(toolbar,'h3','Địa điểm được cấp quyền');
    button(toolbar,'Đăng xuất',()=>{token='';secret.value='';clear();login.hidden=false;});
    const overviewStatus=message(content);
    const reload=button(toolbar,'Tải lại địa điểm và đề xuất',()=>work(overviewStatus,reload,refresh));
    if(!data.places.length){el(content,'p','Chưa có địa điểm được cấp quyền.');return;}
    const placeSelect=select(content,'Địa điểm',data.places.map(place=>[place.id,place.name]));
    const kindSelect=select(content,'Loại đề xuất',Object.entries(kinds));
    const host=el(content,'div'),editorStatus=message(content);
    let editor,revisionItem=null;
    function render(value) {
      dispose();host.replaceChildren();
      const place=data.places.find(row=>row.id===placeSelect.value);
      if(kindSelect.value==='gallery'&&!place.galleryEditable) {
        el(host,'p','Bộ ảnh hiện tại có tài nguyên ngoài phạm vi cấp quyền. Liên hệ quản trị viên.');
        submit.disabled=true;editor=null;dispose=()=>{};return;
      }
      if(kindSelect.value==='campaign'&&place.operational) {
        el(host,'p','Địa điểm điều hướng khai thác không nhận đề xuất ưu đãi.');
        submit.disabled=true;editor=null;dispose=()=>{};return;
      }
      submit.disabled=false;
      if(kindSelect.value==='opening-hours'&&place.legacyHours) el(host,'p','Giờ mở cửa hiện có: '+place.legacyHours);
      const fields=el(host,'div');
      editor=mountEditor(fields,kindSelect.value,place,data.assetIds,value);
      dispose=()=>editor.dispose?.();
    }
    function reset(){revisionItem=null;placeSelect.disabled=false;kindSelect.disabled=false;submit.textContent='Gửi đề xuất';render();}
    placeSelect.addEventListener('change',()=>reset());kindSelect.addEventListener('change',()=>reset());
    const submit=button(content,'Gửi đề xuất',()=>work(editorStatus,submit,async()=>{
      const place=data.places.find(row=>row.id===placeSelect.value),value=editor.getValue();
      if(kindSelect.value==='description'&&!Object.keys(value).length) throw new Error('Hãy thay đổi ít nhất một mô tả.');
      const base={expectedBaseRevision:place.revision,expectedBaseVersion:place.baseVersion};
      const current=generation;
      if(revisionItem) await request('/proposals/'+revisionItem.proposal.id+'/resubmit',{expectedRevision:revisionItem.proposal.revision,value,...base});
      else await request('/proposals',{placeId:place.id,kind:kindSelect.value,value,...base});
      if(current===generation) await refresh();
    }));
    button(content,'Tạo đề xuất mới',reset);
    render();
    el(content,'h3','Đề xuất của tôi');
    for(const item of data.items) {
      const row=el(content,'article');el(row,'h4',proposalText(item));
      const place=data.places.find(entry=>entry.id===item.proposal.target.placeId);
      el(row,'p',place.name);
      if(item.reviewNote) el(row,'p','Ghi chú người duyệt · '+item.reviewNote);
      if(item.baseChanged) el(row,'p','Nội dung gốc đã đổi. Hãy đối chiếu với dữ liệu hiện tại.');
      const details=el(row,'details');el(details,'summary','Nội dung đề xuất');
      showValue(details,'Giá trị đã gửi',item.payload.value);
      if(item.baseChanged||item.canResubmit) showValue(details,'Giá trị hiện tại',currentValue(item.payload.kind,place));
      const copyAllowed=item.baseChanged&&!item.canResubmit&&
        (item.payload.kind!=='gallery'||place.galleryEditable)&&(item.payload.kind!=='campaign'||!place.operational);
      if(item.canResubmit||copyAllowed) button(row,item.canResubmit?'Sửa và gửi lại':'Dùng nội dung để tạo đề xuất mới',()=>{
        revisionItem=item.canResubmit?item:null;placeSelect.value=place.id;kindSelect.value=item.payload.kind;
        placeSelect.disabled=Boolean(revisionItem);kindSelect.disabled=Boolean(revisionItem);
        submit.textContent=revisionItem?'Gửi lại đề xuất':'Gửi đề xuất';render(item.payload.value);
        host.scrollIntoView?.({block:'start'});
      });
    }
  }
  const enter=button(login,'Truy cập',()=>work(status,enter,async()=>{
    token=secret.value.trim();secret.value='';
    try {await refresh();login.hidden=true;} catch(error){token='';throw error;}
  }));
  return {dispose(){token='';secret.value='';clear();root.replaceChildren();}};
}

/** Mount inside the existing admin shell; request uses the shell's /api prefix. */
export function mountPartnerAdmin(root,{request,partners=[],places=[]}={}) {
  let disposed=false,sequence=0;
  const base='/admin/v3/partner-trial';
  const get=path=>request(base+path);
  const post=(path,body)=>request(base+path,{method:'POST',body:JSON.stringify(body)});
  root.replaceChildren();el(root,'h2','Quản lý truy cập và đề xuất đối tác');
  const status=message(root),issued=el(root,'section'),dataHost=el(root,'section');
  const form=el(root,'section');el(form,'h3','Cấp quyền thử nghiệm');
  const partner=partners.length?select(form,'Đối tác',partners.map(row=>[row.id,row.value?.name??row.name??row.id])):field(form,'Partner ID');
  const placeIds=field(form,'Place ID được cấp quyền (mỗi dòng một mã)','textarea');
  const assetIds=field(form,'Asset ID được cấp quyền (mỗi dòng một mã)','textarea');
  const split=value=>value.split(/[,\s]+/).filter(Boolean);
  function prefill() {
    const selected=partners.find(row=>row.id===partner.value);
    if(selected) placeIds.value=(selected.value?.placeIds??selected.placeIds??[]).join('\n');
  }
  if(partners.length){partner.addEventListener('change',prefill);prefill();}
  const issue=button(form,'Cấp mã truy cập 7 ngày',()=>work(status,issue,async()=>{
    const result=await post('/access',{partnerId:partner.value.trim(),placeIds:split(placeIds.value),assetIds:split(assetIds.value)});
    if(disposed)return;
    issued.replaceChildren();el(issued,'p','Mã truy cập chỉ hiển thị một lần. Chuyển riêng cho người thử nghiệm nội bộ.');
    const code=field(issued,'Mã truy cập','input',result.token);code.readOnly=true;
    button(issued,'Ẩn mã',()=>{code.value='';issued.replaceChildren();});
    await refresh();
  }));
  async function refresh() {
    const current=++sequence;
    const [access,review]=await Promise.all([get('/access'),get('/proposals')]);
    if(disposed||current!==sequence)return;
    dataHost.replaceChildren();el(dataHost,'h3','Quyền truy cập');
    for(const item of access.items) {
      const row=el(dataHost,'article');
      const name=partners.find(p=>p.id===item.partnerId)?.value?.name??item.partnerId;
      el(row,'p',name+' · '+item.status+' · '+item.expiresAt);
      el(row,'p','Địa điểm: '+item.placeIds.join(', ')+' · Tài nguyên: '+item.assetIds.join(', '));
      if(item.status==='active') {
        const revoke=button(row,'Thu hồi',()=>work(status,revoke,async()=>{await post('/access/'+item.id+'/revoke',{expectedRevision:item.revision});await refresh();}));
      }
    }
    el(dataHost,'h3','Đề xuất chờ xử lý và lịch sử');
    for(const item of review.items) {
      const row=el(dataHost,'article'),p=item.proposal;el(row,'h4',proposalText(item));
      const place=places.find(entry=>entry.id===p.target.placeId);
      el(row,'p',(place?.name??p.target.placeId)+' · '+p.target.partnerId+' · Tác giả: '+p.authorId);
      const detail=el(row,'section');
      const compare=button(row,'Đối chiếu và xử lý',()=>work(status,compare,async()=>{
        const proposalPath='/proposals/'+p.id;
        const result=await get(proposalPath);
        if(disposed||current!==sequence)return;
        const {proposal:latest,comparison,authorInScope,independentReviewer}=result;
        detail.replaceChildren();
        const active=['submitted','approved','scheduled'].includes(latest.state);
        el(detail,'p',proposalText(result));
        if(latest.state==='scheduled'&&Number.isFinite(latest.publishAt)) el(detail,'p','Có thể áp dụng vào bản nháp từ '+new Date(latest.publishAt).toLocaleString('vi-VN'));
        if(result.reviewNote) el(detail,'p','Ghi chú người duyệt · '+result.reviewNote);
        if(comparison.baseConflict) el(detail,'p',baseConflicts[comparison.baseConflict]);
        if(active&&!authorInScope) el(detail,'p','Quyền của người gửi đã hết hạn, bị thu hồi hoặc nằm ngoài phạm vi hiện tại.');
        if(latest.state==='submitted'&&!independentReviewer) el(detail,'p','Đề xuất cần người duyệt khác người cấp mã thử nghiệm.');
        showValue(detail,'Nội dung gốc · v'+latest.baseRevision,comparison.base?.value);
        showValue(detail,'Nội dung hiện tại'+(comparison.current?' · v'+comparison.current.revision:''),comparison.current?.value);
        showValue(detail,'Nội dung đề xuất',result.payload.value);
        const canAdvance=authorInScope&&!comparison.baseConflict;
        const actions=[];
        let reviewNote,scheduleAt;
        if(latest.state==='submitted') {
          if(canAdvance&&independentReviewer) actions.push(['approve','Duyệt']);
          reviewNote=field(detail,'Ghi chú khi yêu cầu sửa hoặc từ chối','textarea');reviewNote.maxLength=500;
          actions.push(['request-changes','Yêu cầu sửa'],['reject','Từ chối']);
        } else if(latest.state==='approved'&&canAdvance) {
          actions.push(['apply','Áp dụng vào bản nháp']);
          scheduleAt=field(detail,'Thời điểm cho phép áp dụng vào bản nháp (giờ địa phương)');
          scheduleAt.type='datetime-local';
          el(detail,'p','Sau thời điểm này, quản trị viên có thể áp dụng đề xuất. Phát hành công khai qua quy trình phát hành hiện có.');
          actions.push(['schedule','Hẹn giờ áp dụng']);
        } else if(latest.state==='scheduled'&&canAdvance) actions.push(['apply','Áp dụng vào bản nháp']);
        for(const [action,label] of actions) {
          const control=button(detail,label,()=>work(status,control,async()=>{
            const note=action==='request-changes'||action==='reject'?reviewNote.value.trim():'';
            const payload={expectedRevision:latest.revision,...(note?{note}:{})};
            if(action==='schedule') {
              const publishAt=new Date(scheduleAt.value).getTime();
              if(!Number.isFinite(publishAt)||publishAt<=Date.now()) throw new Error('Chọn thời điểm áp dụng trong tương lai.');
              payload.publishAt=publishAt;
            }
            await post(proposalPath+'/'+action,payload);await refresh();
          }));
        }
      }));
    }
  }
  const reload=button(root,'Tải lại',()=>work(status,reload,refresh));
  void work(status,reload,refresh);
  return {dispose(){disposed=true;sequence++;root.replaceChildren();}};
}

