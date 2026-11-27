export const PROFILE_SCOPE = 'sourceKey=legacy-import:v1';
const REGISTRY_URL = '/admin/place-profile-registry';
export const SEEDED_LOCALES = new Set(['vi', 'vn', 'en', 'zh', 'ja', 'ko']);
export function profileNode(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
export function readPath(object, path) {return path.reduce((value, key) => value?.[key], object);}
export function hasPath(object, path) {
  return path.every((key, index) => Object.hasOwn(readPath(object, path.slice(0, index)) || {}, key));
}
export function writePath(object, path, value) {
  let target = object;
  for (const key of path.slice(0, -1)) target = target[key] ??= {};
  target[path.at(-1)] = value;
}
export function profileFields(registry) {
  const fields = [];
  for (const locale of registry?.locales || []) {
    if (SEEDED_LOCALES.has(locale.code)) continue;
    for (const [key, label, maxLength] of [['name', 'Tên', 500], ['description', 'Mô tả', 20000], ['locationDetail', 'Vị trí', 2000]]) {
      fields.push({key: `locales.${locale.code}.${key}`, path: ['locales', locale.code, key], label: `${label} — ${locale.label}`, type: 'text', maxLength, multiline: key !== 'name'});
    }
  }
  for (const definition of registry?.fields || []) {
    if (definition.type === 'localizedText') {
      for (const locale of registry.locales) fields.push({...definition, type: 'text', key: `custom.${definition.id}.${locale.code}`, path: ['custom', definition.id, locale.code], label: `${definition.label} — ${locale.label}`, multiline: true});
    } else fields.push({...definition, key: `custom.${definition.id}`, path: ['custom', definition.id]});
  }
  return fields;
}

// Plain controls only: no HTML, provider callback, script, URL fetch or media rendering.
export function createProfileControl(field, id) {
  const element = profileNode('div');
  const inputs = [];
  let primary;
  function add(type, suffix = '') {
    const input = profileNode(type === 'textarea' ? 'textarea' : type === 'select' ? 'select' : 'input');
    if (input.tagName === 'INPUT') input.type = type;
    if (input.tagName === 'TEXTAREA') input.rows = 3;
    input.id = id + suffix; inputs.push(input); element.appendChild(input); return input;
  }
  if (field.type === 'media') {
    const assetLabel = profileNode('label', 'Mã tài nguyên đã có');assetLabel.htmlFor = id + '-assetId';element.appendChild(assetLabel);
    primary = add('text', '-assetId');primary.maxLength = 128;primary.pattern = '[A-Za-z0-9][A-Za-z0-9._:\\-]{0,127}';
    const altLabel = profileNode('label', 'Văn bản thay thế');altLabel.htmlFor = id + '-alt';element.appendChild(altLabel);
    add('text', '-alt').maxLength = 500;
  } else if (field.type === 'enum') {
    primary = add('select'); primary.add(new Option('Trống (null)', ''));
    for (const option of field.options || []) primary.add(new Option(option.label, option.value));
  } else {
    primary = add(field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : field.type === 'link' ? 'url' : field.multiline ? 'textarea' : 'text');
    if (field.type === 'number') {primary.step = 'any'; if (field.min !== undefined) primary.min = field.min; if (field.max !== undefined) primary.max = field.max;}
    if (field.maxLength || field.max) {if (field.type !== 'number') primary.maxLength = field.maxLength || field.max;}
  }
  function check() {
    primary.setCustomValidity('');
    if (field.type === 'link' && primary.value) {
      try {const url = new URL(primary.value); if (url.protocol !== 'https:' || url.username || url.password || !url.hostname || primary.value.length > 2048 || /[\u0000-\u0020\\]/.test(primary.value)) throw Error();}
      catch {primary.setCustomValidity('Nhập địa chỉ HTTPS đầy đủ.');}
    }
    if (field.type === 'date' && primary.value && (!/^\d{4}-\d{2}-\d{2}$/.test(primary.value) || primary.value.startsWith('0000') || !Number.isFinite(Date.parse(primary.value)) || new Date(primary.value).toISOString().slice(0,10) !== primary.value)) primary.setCustomValidity('Nhập ngày thực theo dạng năm-tháng-ngày.');
    if (field.type === 'media' && inputs[1].value && !primary.value) primary.setCustomValidity('Nhập mã tài nguyên cho văn bản thay thế này.');
  }
  element.addEventListener('input', check);element.addEventListener('change', check);
  return {element, inputs, primary,
    read() {
      if (field.type === 'media') return !primary.value && !inputs[1].value ? null : {assetId: primary.value, alt: inputs[1].value};
      if (primary.value === '') return null;
      return field.type === 'number' ? Number(primary.value) : primary.value;
    },
    write(value) {
      if (field.type === 'media') {primary.value = value?.assetId ?? ''; inputs[1].value = value?.alt ?? '';}
      else {
        if (field.type === 'enum' && value !== null && value !== undefined && !Array.from(primary.options).some(o => o.value === value)) primary.add(new Option(`Giá trị đã lưu: ${value}`, value));
        primary.value = value ?? '';
      }
      check();
    },
    disable(disabled) {for (const input of inputs) input.disabled = disabled;},
    valid() {check(); return inputs.every(input => input.reportValidity());}
  };
}

export function createProfileRegistryView({request, container, onRegistry = () => {}}) {
  let root = null, generation = 0, reportSequence = 0, loaded = false, pending = false, saving = false, blocked = false;
  let state = null, baseline = '', reviewed = null;
  let editor, message, previewButton, saveButton, reloadButton, review, reportBody, reportMessage, reportState, reportSearch;
  const clone = value => JSON.parse(JSON.stringify(value));
  const dirty = () => !!state && JSON.stringify(state.registry) !== baseline;
  const canLeave = () => !saving && (!dirty() || window.confirm('Có thay đổi cấu hình hồ sơ chưa lưu. Bỏ các thay đổi này?'));
  function update() {
    if (!root) return;
    for (const control of editor.querySelectorAll('input,select,textarea,button')) control.disabled = pending || blocked;
    previewButton.disabled = pending || blocked || !dirty();
    saveButton.disabled = pending || blocked || !reviewed || reviewed !== JSON.stringify(state?.registry);
    reloadButton.disabled = pending;
    root.setAttribute('aria-busy', String(pending));
  }
  function changed() {reviewed = null; review.replaceChildren(); update();}
  function say(text) {message.textContent = text;}
  function control(form, label, id, value = '', type = 'text') {
    const wrapper = profileNode('label', label),input = profileNode(type === 'select' ? 'select' : 'input');
    input.id = id;if (type !== 'select') input.type = type;if(type==='checkbox')wrapper.className='toggle-line';input.value = value;wrapper.appendChild(input);form.appendChild(wrapper);return input;
  }
  function button(text, id, parent, callback) {
    const node = profileNode('button', text, 'secondary-button');node.type = 'button';node.id = id;parent.appendChild(node);node.addEventListener('click', callback);return node;
  }
  function renderEditor() {
    editor.replaceChildren();
    const localeList = profileNode('div');
    for (const locale of state.registry.locales) {
      const row = profileNode('div', undefined, 'form-grid two');row.appendChild(profileNode('strong', `${locale.label} (${locale.code})`));
      const name = control(row, 'Tên ngôn ngữ', `profile-locale-label-${locale.code}`, locale.label);name.maxLength = 100;
      name.addEventListener('input', () => {locale.label = name.value; changed();});
      const fallback = control(row, 'Ngôn ngữ hiển thị dự phòng', `profile-locale-fallback-${locale.code}`, '', 'select');fallback.add(new Option('Không dùng dự phòng', ''));
      for (const option of state.registry.locales.filter(item => item.code !== locale.code)) fallback.add(new Option(option.label, option.code));fallback.value = locale.fallback || '';
      fallback.addEventListener('change', () => {locale.fallback = fallback.value || null;changed();});
      row.appendChild(profileNode('p', 'Phông chữ hệ thống. Chỉ hiển thị nội dung đã nhập; không tạo bản dịch.', 'field-help'));
      if (!SEEDED_LOCALES.has(locale.code)) button('Bỏ ngôn ngữ khỏi đề xuất', `profile-remove-locale-${locale.code}`, row, () => {state.registry.locales = state.registry.locales.filter(item => item !== locale);renderEditor();changed();});
      localeList.appendChild(row);
    }
    editor.append(profileNode('h4', 'Ngôn ngữ hồ sơ'), localeList);
    const addLocale = profileNode('form', undefined, 'form-grid two');
    const code = control(addLocale, 'Mã ngôn ngữ mới', 'profile-locale-code');code.required = true;code.maxLength = 35;
    const label = control(addLocale, 'Tên hiển thị', 'profile-locale-label');label.required = true;label.maxLength = 100;
    const fallback = control(addLocale, 'Dự phòng', 'profile-locale-fallback', '', 'select');fallback.add(new Option('Không dùng dự phòng', ''));for (const item of state.registry.locales) fallback.add(new Option(item.label, item.code));fallback.value = 'en';
    button('Thêm ngôn ngữ vào đề xuất', 'profile-add-locale', addLocale, () => {
      if (!addLocale.reportValidity()) return;
      const id = code.value.trim().toLowerCase();
      if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(id) || state.registry.locales.some(item => item.code === id || item.aliases?.includes(id))) {say('Mã ngôn ngữ không hợp lệ hoặc đã tồn tại.');return;}
      state.registry.locales.push({code:id,label:label.value.trim(),aliases:[],fallback:fallback.value || null,font:'system',direction:'ltr',sdkLocale:null});renderEditor();changed();
    });addLocale.addEventListener('submit', event => event.preventDefault());editor.appendChild(addLocale);
    editor.appendChild(profileNode('h4', 'Trường thông tin bổ sung'));
    for (const field of state.registry.fields) {
      const row = profileNode('div', undefined, 'form-grid two');row.appendChild(profileNode('strong', `${field.label} (${field.type})`));
      const name = control(row, 'Tên trường', `profile-field-label-${field.id}`, field.label);name.addEventListener('input', () => {field.label = name.value;changed();});
      const required = control(row, 'Bắt buộc', `profile-field-required-${field.id}`, '', 'checkbox');required.checked = !!field.required;required.addEventListener('change', () => {field.required = required.checked;changed();});
      for (const bound of field.type === 'number' ? ['min','max'] : ['text','localizedText'].includes(field.type) ? ['maxLength'] : []) {
        const limit = control(row, bound === 'min' ? 'Giá trị nhỏ nhất' : bound === 'max' ? 'Giá trị lớn nhất' : 'Số ký tự tối đa', `profile-field-${field.id}-${bound}`, field[bound] ?? '', 'number');
        limit.addEventListener('input', () => {if (limit.value === '') delete field[bound]; else field[bound] = Number(limit.value);changed();});
      }
      if (field.type === 'enum') {
        for (const [index, option] of field.options.entries()) {
          const value = control(row, 'Giá trị lựa chọn', `profile-option-${field.id}-${index}`, option.value);
          const text = control(row, 'Nhãn lựa chọn', `profile-option-label-${field.id}-${index}`, option.label);
          value.addEventListener('input', () => {option.value = value.value;changed();});text.addEventListener('input', () => {option.label = text.value;changed();});
        }
        button('Thêm lựa chọn', `profile-option-add-${field.id}`, row, () => {field.options.push({value:'',label:''});renderEditor();changed();});
      }
      button('Bỏ trường khỏi đề xuất', `profile-remove-field-${field.id}`, row, () => {state.registry.fields = state.registry.fields.filter(item => item !== field);renderEditor();changed();});editor.appendChild(row);
    }
    const addField = profileNode('form', undefined, 'form-grid two');
    const id = control(addField, 'Mã trường mới', 'profile-field-id');id.required = true;id.pattern = '[a-z][a-z0-9_]{0,63}';
    const name = control(addField, 'Tên trường', 'profile-field-label');name.required = true;
    const type = control(addField, 'Loại dữ liệu', 'profile-field-type', '', 'select');
    const typeLabels = {text:'Văn bản',number:'Số',date:'Ngày',enum:'Danh sách lựa chọn',link:'Liên kết HTTPS',media:'Tham chiếu tài nguyên',localizedText:'Văn bản theo ngôn ngữ'};
    for (const item of state.capabilities?.fieldTypes || Object.keys(typeLabels)) type.add(new Option(typeLabels[item] || item, item));
    button('Thêm trường vào đề xuất', 'profile-add-field', addField, () => {
      if (!addField.reportValidity()) return;
      if (state.registry.fields.some(item => item.id === id.value)) {say('Mã trường đã tồn tại.');return;}
      const field = {id:id.value,label:name.value.trim(),type:type.value,required:false};
      if (type.value === 'enum') field.options = [{value:'',label:''}];
      state.registry.fields.push(field);renderEditor();changed();
    });addField.addEventListener('submit', event => event.preventDefault());editor.appendChild(addField);update();
  }
  function mount() {
    if (root) return;
    root = profileNode('section', undefined, 'panel-card');root.id = 'profile-registry-panel';
    root.append(profileNode('h3', 'Ngôn ngữ và trường thông tin hồ sơ'),profileNode('p', 'Thay đổi được xem trước trước khi lưu. Dữ liệu đã nhập được bảo vệ; ngôn ngữ không có nội dung sẽ hiển thị là còn thiếu.', 'field-help'));
    editor = profileNode('div');editor.id = 'profile-registry-editor';root.appendChild(editor);
    const actions = profileNode('div', undefined, 'form-actions');
    previewButton = button('Xem trước cấu hình', 'profile-registry-preview', actions, () => {
      if (pending || blocked || !dirty()) return;
      if (Array.from(editor.querySelectorAll('input')).filter(input => !input.closest('form')).some(input => !input.reportValidity())) return;
      reviewed = JSON.stringify(state.registry);review.replaceChildren(profileNode('h4', 'Cấu hình sẽ lưu'));
      for (const locale of state.registry.locales) review.appendChild(profileNode('p', `Ngôn ngữ: ${locale.label} (${locale.code}); dự phòng: ${locale.fallback || 'không'}`));
      for (const field of state.registry.fields) review.appendChild(profileNode('p', `Trường: ${field.label} (${field.type})${field.required ? ' — bắt buộc' : ''}`));update();
    });
    saveButton = button('Lưu cấu hình đã xem trước', 'profile-registry-save', actions, () => void save());
    reloadButton = button('Tải lại cấu hình', 'profile-registry-reload', actions, () => void load({force:true}));
    message = profileNode('p', '', 'form-message');message.id = 'profile-registry-message';message.setAttribute('role','status');
    review = profileNode('div');review.id = 'profile-registry-review';root.append(actions,message,review);
    const report = profileNode('section');report.id = 'profile-report';report.appendChild(profileNode('h4', 'Mức đầy đủ của hồ sơ'));
    reportState = control(report, 'Lọc hồ sơ', 'profile-report-state', '', 'select');for (const [value,label] of [['all','Tất cả'],['draft','Có bản nháp'],['incomplete','Còn thiếu nội dung bắt buộc'],['conflict','Cần đối chiếu']]) reportState.add(new Option(label,value));
    reportSearch = control(report, 'Tìm tên hoặc mã hồ sơ', 'profile-report-search');
    button('Tải báo cáo hồ sơ', 'profile-report-refresh', report, () => void loadReport());
    reportState.addEventListener('change', () => void loadReport());reportMessage = profileNode('p');reportMessage.id = 'profile-report-message';reportMessage.setAttribute('role','status');
    reportBody = profileNode('div');reportBody.id = 'profile-report-items';report.append(reportMessage,reportBody);root.appendChild(report);container.appendChild(root);update();
  }
  async function loadReport() {
    const token = ++reportSequence;reportMessage.textContent = 'Đang tải mức đầy đủ…';
    try {
      const data = await request(`/admin/place-profiles/report?${PROFILE_SCOPE}&state=${encodeURIComponent(reportState.value)}&page=1&pageSize=25&q=${encodeURIComponent(reportSearch.value.trim())}`);
      if (token !== reportSequence || !root) return;
      reportBody.replaceChildren();for (const item of data.items) {const row = profileNode('p');row.textContent = `${item.name || item.placeId} — ${item.hasDraft ? 'Có bản nháp' : 'Chưa có bản nháp'} — ${item.status || ''}${item.completeness?.missing?.length ? `; Còn thiếu: ${item.completeness.missing.join(', ')}` : ''}`;reportBody.appendChild(row);}
      reportMessage.textContent = `${data.total} hồ sơ; trang ${data.page}.`;
    } catch (error) {if (token === reportSequence && root) {reportBody.replaceChildren();reportMessage.textContent = `Chưa tải được báo cáo${error.status ? ` (${error.status})` : ''}.`;}}
  }
  async function load({force=false} = {}) {
    if (pending || (force && !canLeave()) || (!force && loaded)) return;
    mount();const token = ++generation;pending = true;say('Đang tải cấu hình…');update();
    try {
      const data = await request(REGISTRY_URL);if (token !== generation || !root) return;
      if (!Array.isArray(data.registry?.locales) || !Array.isArray(data.registry?.fields) || !Number.isInteger(data.registryRevision)) throw Error('Cấu hình không hợp lệ.');
      state = clone(data);baseline = JSON.stringify(state.registry);reviewed = null;blocked = false;loaded = true;review.replaceChildren();renderEditor();onRegistry(clone(data));say('Đã đọc cấu hình hồ sơ.');void loadReport();
    } catch (error) {if (token === generation && root) {blocked = true;say(`Chưa tải được cấu hình${error.status ? ` (${error.status})` : ''}. Chỉ dùng các trường hiện có.`);}}
    finally {if (token === generation && root) {pending = false;update();}}
  }
  async function save() {
    if (pending || blocked || !reviewed || reviewed !== JSON.stringify(state.registry)) return;
    const token = ++generation,proposal = clone(state.registry);pending = true;saving = true;update();say('Đang lưu cấu hình…');
    try {
      const ack = await request(REGISTRY_URL,{method:'PUT',body:JSON.stringify({expectedRegistryRevision:state.registryRevision,registry:proposal})});if (token !== generation || !root) return;
      if (ack.registryRevision !== state.registryRevision + 1 || JSON.stringify(ack.registry) !== JSON.stringify(proposal)) throw Error('Phản hồi lưu không khớp cấu hình đã xem.');
      const data = await request(REGISTRY_URL);if (token !== generation || !root) return;
      if (data.registryRevision !== ack.registryRevision || JSON.stringify(data.registry) !== JSON.stringify(ack.registry)) throw Error('Cấu hình thay đổi khi đọc lại.');
      state = clone(data);baseline = JSON.stringify(state.registry);reviewed = null;blocked = false;renderEditor();review.replaceChildren();onRegistry(clone(data));say('Đã lưu và đọc lại cấu hình hồ sơ.');void loadReport();
    } catch (error) {if (token === generation && root) {blocked = true;reviewed = null;say(`Chưa lưu/đọc lại được cấu hình${error.status ? ` (${error.status})` : ''}. Đề xuất được giữ; hãy tải lại trước khi lưu tiếp.`);}}
    finally {if (token === generation && root) {pending = false;saving = false;update();}}
  }
  function invalidate() {generation++;reportSequence++;root?.remove();root = null;state = null;baseline = '';reviewed = null;loaded = false;pending = false;saving = false;blocked = false;}
  window.addEventListener('beforeunload', event => {if (dirty() || saving) {event.preventDefault();event.returnValue = '';}});
  return {load,canLeave,invalidate};
}
