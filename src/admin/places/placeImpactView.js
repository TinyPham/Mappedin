// WP07 is evidence-only until vendor geometry and release gates are approved.
const sourceKey='legacy-import:v1';
const placeUuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const groups={areaInformation:'Thông tin khu vực',areaCategory:'Danh mục hiện tại',areaColor:'Màu hiển thị',
  areaVisual:'Kiểu hiển thị',kioskDevices:'Điểm đặt kiosk',flightGate:'Cổng chuyến bay',flightBelt:'Băng chuyền',
  flightCheckIn:'Quầy làm thủ tục',models3D:'Model cùng tầng',locationAsset:'Tài nguyên cùng tầng'};
const blockers={WP04_VENDOR_ARTIFACT_REQUIRED:'Chưa nghiệm thu gói bản đồ Mappedin bất biến.',
  WP04_VENDOR_LICENSE_REQUIRED:'Chưa xác minh quyền sử dụng và phát hành gói bản đồ.',
  WP07_APPLY_NOT_IMPLEMENTED:'Chưa có chức năng áp dụng thay liên kết; hiện chỉ đối chiếu tham chiếu.',
  LEGACY_UNKNOWN_IDENTITY:'Chưa xác nhận loại danh tính và điều kiện chuyển liên kết.',
  DUPLICATE_MAPPEDIN_ID:'ID bản đồ có nhiều khu vực cùng tham chiếu; cần xác minh riêng.',
  CURRENT_BINDING_DRIFT:'Liên kết hiện tại khác bản đối chiếu.',
  CURRENT_FLOOR_UNRESOLVED:'Chưa xác minh tầng hiện tại trong danh mục tầng.',
  AMBIGUOUS_INFORMATION:'Thông tin nguồn chưa có một kết quả duy nhất.',
  SOURCE_CONTENT_DRIFT:'Nguồn nội dung khác bản nháp đã lưu.',
  SOURCE_PLACE_UNAVAILABLE:'Khu vực hoặc nguồn chưa sẵn sàng.',
  TARGET_ALREADY_BOUND:'Khu vực đối chiếu đã có liên kết hiện tại.'};
const scopes={'area-id':'Liên kết trực tiếp bằng AreaListID',
  'mappedin-id':'Theo MappedinID; cần đối chiếu nếu ID trùng',
  'area-id-or-mappedin-id':'Theo AreaListID hoặc MappedinID',
  'floor-scope':'Cùng tầng, không phải liên kết trực tiếp'};
const expectedScope={areaInformation:'area-id',areaCategory:'area-id',
  areaColor:'mappedin-id',areaVisual:'mappedin-id',kioskDevices:'mappedin-id',
  flightGate:'area-id-or-mappedin-id',flightBelt:'area-id-or-mappedin-id',
  flightCheckIn:'area-id-or-mappedin-id',models3D:'floor-scope',locationAsset:'floor-scope'};
const node=(tag,value)=>{const n=document.createElement(tag);if(value!==undefined)n.textContent=String(value);return n;};
const line=(label,value)=>node('p',`${label}: ${value===null||value===undefined||value===''?'Chưa có':value}`);
const hash=value=>typeof value==='string'&&/^[0-9a-f]{64}$/i.test(value);
const record=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const samePlace=(value,placeId)=>typeof value==='string'&&value.toLowerCase()===placeId.toLowerCase();
function verified(report,placeId){
  if(!record(report)||report.mode!=='staging-impact-read-only'||!samePlace(report.placeId,placeId)||
    report.readOnly!==true||report.applyAllowed!==false||report.geometrySwitchAllowed!==false||
    report.publicRuntimeAllowed!==false||report.source?.sourceKey!==sourceKey||
    !samePlace(report.identity?.placeId,placeId)||!record(report.currentBinding)||!record(report.floor)||
    !record(report.content)||!Array.isArray(report.ambiguity?.candidates)||!Array.isArray(report.blockers)||
    !hash(report.evidenceSha256))return false;
  return Object.keys(groups).every(key=>{
    const group=report.references?.[key];
    return group&&Number.isSafeInteger(group.count)&&group.count>=0&&Array.isArray(group.rows)&&
      group.count===group.rows.length&&typeof group.table==='string'&&
      group.relation===expectedScope[key]&&group.directBinding===(group.relation==='area-id')&&
      typeof group.ambiguous==='boolean'&&hash(group.sha256);
  });
}

function verifiedPreview(preview,placeId,targetPlaceId,observedDigest){
  return record(preview)&&Object.keys(preview).length===10&&preview.mode==='staging-remap-preview-read-only'&&
    preview.readOnly===true&&preview.applyAllowed===false&&preview.geometrySwitchAllowed===false&&
    preview.publicRuntimeAllowed===false&&preview.geometryOverlayAvailable===false&&
    hash(preview.previewSha256)&&Array.isArray(preview.blockers)&&preview.blockers.every(item=>
      typeof item?.code==='string'&&item.code.length>0&&typeof item.detail==='string')&&
    verified(preview.source,placeId)&&preview.source.evidenceSha256===observedDigest&&verified(preview.target,targetPlaceId);
}

function appendBlockers(container,items){
  const list=node('ul');
  for(const item of items)
    list.appendChild(node('li',Object.hasOwn(blockers,item.code)?blockers[item.code]:item.detail||item.code||'Chưa rõ điều kiện'));
  container.appendChild(list);
}

function populate(report,container){
  const identity=node('section');identity.appendChild(node('h4','Danh tính và phiên bản đang ghi nhận'));
  for(const [label,value] of [
    ['PlaceId',report.identity.placeId],['AreaListID',report.identity.areaListId],
    ['MappedinID',report.identity.mappedinId],['Loại danh tính',report.identity.identityKind],
    ['Trạng thái',report.identity.lifecycle],['SourceArtifactId',report.source.sourceArtifactId],
    ['Phiên bản liên kết',report.currentBinding.versionNo],
    ['Mã phiên bản liên kết',report.currentBinding.bindingVersionId],
    ['Tầng nguồn',report.floor.sourceFloorKey],['Tầng bản phát hành',report.floor.bindingSourceFloorKey],
    ['FloorId hiện tại',report.floor.floorId],['Revision nội dung',report.content.draftRevision],
    ['Hash nội dung nguồn',report.content.sourceHash],
    ['Hash gốc bản nháp',report.content.draftBaseContentHash]])identity.appendChild(line(label,value));
  container.appendChild(identity);

  const candidates=node('section');candidates.append(node('h4','Ứng viên trùng ID'),
    node('p','Các ứng viên chỉ dùng để đối chiếu. Không tự chọn Place chuẩn hoặc thay liên kết.'));
  const ctable=node('table');ctable.className='data-table';
  const chead=node('tr');for(const label of ['PlaceId','AreaListID','MappedinID','Số bản ghi cùng ID'])chead.appendChild(node('th',label));
  ctable.appendChild(chead);
  for(const item of report.ambiguity.candidates){
    const row=node('tr');
    for(const value of [item.placeId,item.areaListId,item.mappedinId,item.sourceDuplicateCount])row.appendChild(node('td',value??'—'));
    ctable.appendChild(row);
  }
  candidates.appendChild(ctable);container.appendChild(candidates);

  const references=node('section');references.appendChild(node('h4','Tham chiếu có thể bị ảnh hưởng'));
  const table=node('table');table.className='data-table';
  const header=node('tr');for(const label of ['Nhóm tham chiếu','Số lượng','Phạm vi'])header.appendChild(node('th',label));
  table.appendChild(header);
  for(const key of Object.keys(groups)){
    const group=report.references[key],row=node('tr');
    for(const value of [groups[key],group.count,scopes[group.relation]])row.appendChild(node('td',value));
    table.appendChild(row);
    if(group.count){
      const details=node('details');details.append(node('summary',`Bằng chứng ${groups[key]}`),line('SHA-256',group.sha256));
      const pre=node('pre',JSON.stringify(group.rows,null,2));
      pre.style.whiteSpace='pre-wrap';pre.style.overflowWrap='anywhere';details.appendChild(pre);references.appendChild(details);
    }
  }
  references.prepend(table);container.appendChild(references);
  const pending=node('section');pending.appendChild(node('h4','Điều kiện chưa đạt'));
  appendBlockers(pending,report.blockers);container.appendChild(pending);
  const proof=line('Mã đối chiếu SHA-256',report.evidenceSha256);proof.className='field-help';
  proof.style.overflowWrap='anywhere';container.appendChild(proof);
}

function comparisonTable(label,columns,rows){
  const wrapper=node('div');wrapper.className='table-wrap';
  const table=node('table');table.className='data-table';
  const head=node('thead'),header=node('tr'),body=node('tbody');
  const caption=node('caption',label);
  for(const column of columns){
    const cell=node('th',column);cell.scope='col';header.appendChild(cell);
  }
  head.appendChild(header);
  for(const [field,...values] of rows){
    const row=node('tr'),heading=node('th',field);heading.scope='row';row.appendChild(heading);
    for(const value of values){
      const cell=node('td',value===null||value===undefined||value===''?'Chưa có':value);
      cell.style.overflowWrap='anywhere';row.appendChild(cell);
    }
    body.appendChild(row);
  }
  table.append(caption,head,body);wrapper.appendChild(table);
  return wrapper;
}

function populatePreview(preview,container){
  const reports=[preview.source,preview.target];
  const identityRows=[
    ['PlaceId',report=>report.identity.placeId],
    ['AreaListID',report=>report.identity.areaListId],
    ['MappedinID',report=>report.identity.mappedinId],
    ['AreaListID đang liên kết',report=>report.currentBinding.sourceAreaListId],
    ['MappedinID đang liên kết',report=>report.currentBinding.sourceMappedinId],
    ['Tầng nguồn',report=>report.floor.sourceFloorKey],
    ['Phiên bản liên kết',report=>report.currentBinding.versionNo],
    ['Mã phiên bản liên kết',report=>report.currentBinding.bindingVersionId],
    ['Revision nội dung',report=>report.content.draftRevision],
    ['Hash nội dung nguồn',report=>report.content.sourceHash]
  ].map(([label,read])=>[label,...reports.map(read)]);
  const groupRows=Object.entries(groups).map(([key,label])=>{
    const [source,target]=reports.map(report=>report.references[key]);
    const sameHash=source.sha256.toLowerCase()===target.sha256.toLowerCase();
    return [label,source.count,target.count,sameHash?'Cùng SHA-256':'Khác SHA-256'];
  });
  container.append(node('p','Chưa có bản xem trước hình học.'),
    node('p','Báo cáo chỉ đọc. Chưa hỗ trợ áp dụng thay đổi liên kết.'));
  if(preview.blockers.length)appendBlockers(container,preview.blockers);
  const proof=line('Mã xem trước SHA-256',preview.previewSha256);
  proof.className='field-help';proof.style.overflowWrap='anywhere';
  container.append(comparisonTable('Danh tính và phiên bản',['Trường','Khu vực hiện tại','Khu vực đối chiếu'],identityRows),
    comparisonTable('Thay đổi tham chiếu',['Nhóm tham chiếu','Số lượng hiện tại','Số lượng đối chiếu','So sánh bằng chứng'],groupRows),proof);
}

function createRemapComparison({request,placeId,placePath,observedDigest}){
  const panel=node('section');panel.setAttribute('aria-labelledby','place-remap-heading');
  const heading=node('h4','Đối chiếu liên kết chỉ đọc');heading.id='place-remap-heading';
  const input=node('input');input.id='place-remap-target';input.type='text';
  input.autocomplete='off';input.spellcheck=false;
  input.setAttribute('aria-describedby','place-remap-target-help');
  const label=node('label','PlaceId khu vực đối chiếu');label.htmlFor=input.id;
  const help=node('p','Nhập UUID của một khu vực đã tồn tại và khác khu vực hiện tại.');
  help.id='place-remap-target-help';
  const button=node('button','Xem trước đối chiếu liên kết');button.type='button';
  button.className='secondary-button';button.disabled=true;
  const message=node('p');message.setAttribute('role','status');
  const result=node('div');
  panel.append(heading,label,input,help,button,message,result);

  let sequence=0,stale=false;
  const targetId=()=>input.value.trim().toLowerCase();
  function validTarget(){
    const id=targetId();
    return placeUuid.test(id)&&!samePlace(id,placeId);
  }
  input.addEventListener('input',()=>{
    sequence++;
    result.replaceChildren();
    if(!stale)message.textContent='';
    button.disabled=stale||!validTarget();
  });
  button.addEventListener('click',async()=>{
    if(button.disabled||stale||!validTarget())return;
    const token=++sequence,targetPlaceId=targetId();
    const isCurrent=()=>panel.isConnected&&token===sequence;
    button.disabled=true;
    result.replaceChildren();
    message.textContent='Đang đọc đối chiếu…';
    try{
      const query=`sourceKey=${sourceKey}&targetPlaceId=${targetPlaceId}&expectedEvidenceSha256=${observedDigest}`;
      const preview=await request(`${placePath}/remap-preview?${query}`);
      if(!isCurrent())return;
      if(!verifiedPreview(preview,placeId,targetPlaceId,observedDigest))
        throw Error('Không xác minh được báo cáo đối chiếu.');
      populatePreview(preview,result);
      message.textContent='Đã đọc đối chiếu.';
    }catch(error){
      if(!isCurrent())return;
      result.replaceChildren();
      stale=error.status===409;
      message.textContent=stale?'Dữ liệu đối chiếu đã thay đổi. Chạy lại kiểm tra tham chiếu trước khi xem trước.':
        error.message||'Không tải được đối chiếu.';
    }finally{
      if(isCurrent())button.disabled=stale||!validTarget();
    }
  });
  return panel;
}

export function createPlaceImpactView({request,container}){
  let root=null,generation=0;
  function invalidate(){generation++;root?.remove();root=null;}
  function open(placeId){
    invalidate();const token=generation,placePath=`/admin/places/${encodeURIComponent(placeId)}`;
    root=node('section');root.id='place-impact-panel';
    const button=node('button','Kiểm tra tham chiếu trước khi chuyển liên kết');
    button.type='button';button.className='secondary-button';
    const message=node('p');message.setAttribute('role','status');
    const content=node('div');
    root.append(node('h3','Tham chiếu của khu vực'),
      node('p','Báo cáo chỉ đọc. Phạm vi kiểm tra bao gồm model và tài nguyên cùng tầng.'),
      button,message,content);container.appendChild(root);
    button.addEventListener('click',async()=>{
      if(button.disabled)return;
      button.disabled=true;message.textContent='Đang đọc tham chiếu…';content.replaceChildren();
      try{
        const report=await request(`${placePath}/impact?sourceKey=${sourceKey}`);
        if(token!==generation||!root)return;
        if(!verified(report,placeId))throw Error('Không xác minh được báo cáo tham chiếu.');
        populate(report,content);
        content.appendChild(createRemapComparison({request,placeId,placePath,observedDigest:report.evidenceSha256}));
        message.textContent='Đã đọc tham chiếu. Chưa đủ điều kiện chuyển liên kết bản đồ.';
      }catch(error){if(token===generation&&root){content.replaceChildren();message.textContent=error.message||'Không tải được tham chiếu.';}}
      finally{if(token===generation&&root)button.disabled=false;}
    });
  }
  return {open,invalidate};
}
