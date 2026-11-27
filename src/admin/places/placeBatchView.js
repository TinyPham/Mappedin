import {profileFields, createProfileControl, writePath, profileNode, PROFILE_SCOPE} from './profileRegistryView.js';

const LEGACY_FIELDS = [
  ...[['VN','Tiếng Việt'],['EN','English'],['ZH','中文'],['JA','日本語'],['KO','한국어']].flatMap(([key,language]) => [
    {key,label:`Tên — ${language}`,type:'text',maxLength:500},
    {key:`Information${key === 'VN' ? 'VI' : key}`,label:`Mô tả — ${language}`,type:'text',maxLength:20000,multiline:true},
    {key:`LocationDetail_${key}`,label:`Vị trí — ${language}`,type:'text',maxLength:2000,multiline:true}
  ]),{key:'Phone',label:'Điện thoại',type:'text',maxLength:200},{key:'OpeningHours',label:'Giờ mở cửa',type:'text',maxLength:2000,multiline:true}
];

export function createPlaceBatchView({request,container}) {
  let root = null,generation = 0,pending = false,blocked = false,registry = null,preview = null;
  let fieldSelect,valueHost,valueControl,clearControl,previewButton,applyButton,message,result,count;
  const selected = new Map(),checkboxes = new Map();
  let fields = LEGACY_FIELDS;
  function dirty() {return selected.size > 0 || !!valueControl?.read();}
  function canLeave() {return !pending && (!dirty() || window.confirm('Có lựa chọn cập nhật nhiều hồ sơ chưa hoàn tất. Bỏ lựa chọn này?'));}
  function ids() {return Array.from(selected.keys()).sort();}
  function say(text) {message.textContent = text;}
  function field() {return fields.find(item => item.key === fieldSelect.value);}
  function proposal() {
    const data = {placeIds:ids()},value = clearControl.checked ? null : valueControl.read(),definition = field();
    if (definition.path) {data.extendedChanges = {};writePath(data.extendedChanges,definition.path,value);}
    else data.changes = {[definition.key]:value};
    return data;
  }
  function update() {
    if (!root) return;
    count.textContent = `Đã chọn ${selected.size}/50 hồ sơ. Lựa chọn giữ qua các trang; bộ lọc không tự chọn thêm hồ sơ.`;
    for (const control of root.querySelectorAll('input,select,button')) control.disabled = pending || blocked;
    root.querySelector('#place-batch-reset').disabled = pending;
    for (const nodes of checkboxes.values()) for (const checkbox of nodes) checkbox.disabled = pending || blocked;
    valueControl?.disable(pending || blocked || clearControl.checked);
    previewButton.disabled = pending || blocked || !selected.size || selected.size > 50 || !field() || (!clearControl.checked && valueControl.read() === null);
    applyButton.disabled = pending || blocked || !preview?.complete;
    root.setAttribute('aria-busy',String(pending));
  }
  function changed() {preview = null;result?.replaceChildren();update();}
  function renderValue() {
    valueHost.replaceChildren();valueControl = createProfileControl(field(),'place-batch-value');valueHost.appendChild(valueControl.element);
    valueControl.element.addEventListener('input',changed);valueControl.element.addEventListener('change',changed);changed();
  }
  function mount() {
    if (root) return;
    root = profileNode('section',undefined,'panel-card');root.id = 'place-batch-editor';root.append(profileNode('h3','Cập nhật nhiều hồ sơ'),profileNode('p','Chọn từng hồ sơ rồi xem trước. Chỉ áp dụng khi tất cả hồ sơ hợp lệ và không thiếu nội dung bắt buộc. Không tự loại hồ sơ lỗi khỏi lựa chọn.','field-help'));
    count = profileNode('p');count.id = 'place-batch-count';root.appendChild(count);
    const form = profileNode('form',undefined,'form-grid two');form.addEventListener('submit',event=>event.preventDefault());
    const fieldLabel = profileNode('label','Trường sẽ cập nhật');fieldSelect = profileNode('select');fieldSelect.id = 'place-batch-field';fieldLabel.htmlFor = fieldSelect.id;fieldLabel.appendChild(fieldSelect);form.appendChild(fieldLabel);
    valueHost = profileNode('div');form.appendChild(valueHost);
    const clearLabel = profileNode('label','Đặt trống (null) cho trường đã chọn');clearControl = profileNode('input');clearControl.type = 'checkbox';clearControl.id = 'place-batch-clear';clearLabel.htmlFor = clearControl.id;clearLabel.appendChild(clearControl);form.appendChild(clearLabel);
    const actions = profileNode('div',undefined,'form-actions');previewButton = profileNode('button','Xem trước cập nhật','secondary-button');previewButton.id = 'place-batch-preview';applyButton = profileNode('button','Áp dụng cho toàn bộ lựa chọn','primary-button');applyButton.id = 'place-batch-apply';
    const reset = profileNode('button','Bỏ toàn bộ lựa chọn','secondary-button');reset.id = 'place-batch-reset';for (const button of [previewButton,applyButton,reset]) button.type = 'button';actions.append(previewButton,applyButton,reset);form.appendChild(actions);
    message = profileNode('p','','form-message');message.id = 'place-batch-message';message.setAttribute('role','status');result = profileNode('div');result.id = 'place-batch-result';root.append(form,message,result);container.appendChild(root);
    fieldSelect.addEventListener('change',renderValue);clearControl.addEventListener('change',changed);
    previewButton.addEventListener('click',()=>void fetchPreview());applyButton.addEventListener('click',()=>void apply());reset.addEventListener('click',()=>{if (!canLeave()) return;selected.clear();for (const nodes of checkboxes.values()) for (const node of nodes) node.checked = false;blocked = false;valueControl.write(null);clearControl.checked = false;changed();say('Đã bỏ lựa chọn.');});
  }
  async function fetchPreview() {
    if (pending || blocked || !selected.size || selected.size > 50 || (!clearControl.checked && !valueControl.valid())) return;
    const token = ++generation,data = proposal();pending = true;preview = null;update();say('Đang kiểm tra từng hồ sơ…');
    try {
      const response = await request(`/admin/places/content/batch/preview?${PROFILE_SCOPE}`,{method:'POST',body:JSON.stringify(data)});
      if (token !== generation || !root) return;
      const matches = Array.isArray(response.items) && response.items.length === data.placeIds.length && new Set(response.items.map(item=>item.placeId.toLowerCase())).size === data.placeIds.length && response.items.every(item=>data.placeIds.includes(item.placeId.toLowerCase()));
      const complete = matches && response.complete === true && typeof response.previewHash === 'string' && response.items.every(item=>!item.error && item.context && !(item.after?.completeness?.missing?.length));
      preview = complete ? {...response,proposal:data,complete:true} : null;result.replaceChildren();
      for (const item of response.items || []) {
        const row = profileNode('div');row.appendChild(profileNode('strong',selected.get(item.placeId.toLowerCase())?.name || item.placeId));
        if (item.error) row.appendChild(profileNode('p',`${item.error.message || item.error.code}`));
        if (item.after?.completeness?.missing?.length) row.appendChild(profileNode('p',`Còn thiếu: ${item.after.completeness.missing.join(', ')}`));
        if (item.before && item.after) {
          const definition = field(),before = definition.path ? definition.path.reduce((value,key)=>value?.[key],item.before.extended) : item.before.effective?.[definition.key],after = definition.path ? definition.path.reduce((value,key)=>value?.[key],item.after.extended) : item.after.effective?.[definition.key];
          row.appendChild(profileNode('p',`Trước: ${JSON.stringify(before ?? null)} → Sau: ${JSON.stringify(after ?? null)}`));
        }
        result.appendChild(row);
      }
      say(complete ? 'Đã xem trước toàn bộ lựa chọn. Chưa áp dụng.' : 'Chưa thể áp dụng: một hoặc nhiều hồ sơ không hợp lệ hoặc còn thiếu nội dung bắt buộc.');
    } catch (error) {if (token === generation && root) {preview = null;if ([401,403].includes(error.status)) blocked = true;say(error.status === 413 ? 'Bản xem trước quá lớn (413). Chọn ít hồ sơ hơn rồi xem trước lại. Lựa chọn được giữ; chưa có cập nhật nào.' : `Không xem trước được${error.status ? ` (${error.status})` : ''}. Lựa chọn được giữ.`);}}
    finally {if (token === generation && root) {pending = false;update();}}
  }
  async function apply() {
    if (pending || blocked || !preview?.complete) return;
    const token = ++generation,reviewed = preview;pending = true;update();say('Đang áp dụng toàn bộ lựa chọn…');
    try {
      const response = await request(`/admin/places/content/batch/apply?${PROFILE_SCOPE}`,{method:'POST',body:JSON.stringify({...reviewed.proposal,previewHash:reviewed.previewHash,contexts:reviewed.items.map(item=>({placeId:item.placeId,...item.context}))})});
      if (token !== generation || !root) return;
      if (response.complete !== true || response.appliedCount !== reviewed.proposal.placeIds.length || response.items?.length !== response.appliedCount) throw Error('Phản hồi không xác minh được toàn bộ lựa chọn.');
      preview = null;selected.clear();for (const nodes of checkboxes.values()) for (const node of nodes) node.checked = false;valueControl.write(null);clearControl.checked = false;say(`Đã áp dụng cho ${response.appliedCount} hồ sơ nội dung. Danh sách nguồn vẫn giữ nguyên.`);
    } catch (error) {if (token === generation && root) {preview = null;blocked = true;say(`Chưa xác minh được kết quả${error.status ? ` (${error.status})` : ''}. Giữ lựa chọn; bỏ lựa chọn rồi đọc lại hồ sơ trước khi thử tiếp.`);}}
    finally {if (token === generation && root) {pending = false;update();}}
  }
  function setRegistry(data) {
    if ((registry && dirty()) || pending) return;
    registry = data.registry;fields = [...LEGACY_FIELDS,...profileFields(registry)];mount();fieldSelect.replaceChildren();for (const item of fields) fieldSelect.add(new Option(item.label,item.key));fieldSelect.value = 'Phone';renderValue();
  }
  function attachSelection(parent,item) {
    const label = profileNode('label','Chọn để cập nhật nhiều hồ sơ','field-help'),checkbox = profileNode('input');checkbox.type = 'checkbox';checkbox.dataset.placeSelect = item.placeId;checkbox.setAttribute('aria-label',`Chọn ${item.name || item.placeId}`);checkbox.checked = selected.has(item.placeId.toLowerCase());checkbox.disabled = pending || blocked;
    label.prepend(checkbox);parent.appendChild(label);const key = item.placeId.toLowerCase();if (!checkboxes.has(key)) checkboxes.set(key,new Set());checkboxes.get(key).add(checkbox);
    checkbox.addEventListener('change',()=>{if (checkbox.checked) {if (selected.size >= 50) {checkbox.checked = false;if (message) say('Chỉ chọn tối đa 50 hồ sơ.');return;}selected.set(key,item);} else selected.delete(key);changed();});
  }
  function invalidate() {generation++;root?.remove();root = null;registry = null;preview = null;pending = false;blocked = false;selected.clear();checkboxes.clear();valueControl = null;}
  window.addEventListener('beforeunload',event=>{if (dirty() || pending) {event.preventDefault();event.returnValue = '';}});
  return {setRegistry,attachSelection,canLeave,invalidate};
}
