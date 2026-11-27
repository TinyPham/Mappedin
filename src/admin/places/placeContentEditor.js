import {profileFields, createProfileControl, readPath, hasPath, writePath, profileNode} from './profileRegistryView.js';

const SOURCE_KEY = 'legacy-import:v1';
const LOCALES = [['VN', 'Tiếng Việt'], ['EN', 'Tiếng Anh'], ['ZH', 'Tiếng Trung'], ['JA', 'Tiếng Nhật'], ['KO', 'Tiếng Hàn']];
const FIELDS = LOCALES.flatMap(([locale, language]) => [
  {key: locale, label: `Tên — ${language}`, max: 500},
  {key: `Information${locale === 'VN' ? 'VI' : locale}`, label: `Mô tả — ${language}`, max: 20000, multiline: true},
  {key: `LocationDetail_${locale}`, label: `Vị trí — ${language}`, max: 2000, multiline: true}
]).concat([{key: 'Phone', label: 'Điện thoại', max: 200}, {key: 'OpeningHours', label: 'Giờ mở cửa', max: 2000, multiline: true}]);

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function display(value) {
  return value === null ? 'Trống (null)' : value === '' ? 'Chuỗi rỗng' : typeof value === 'object' ? JSON.stringify(value) : value;
}

// The allowlist is deliberately content-only: identity, category and floor never enter a PATCH.
export function createPlaceContentEditor({request, container, onCancel}) {
  let generation = 0;
  let root = null, form, message, saveButton, cancelButton, reloadButton, extraGrid, completenessNode, reconcileRoot, reconcileOpen;
  let snapshot = null, placeId = null, pending = false, blocked = false;
  let extraFields = [], reconcileDirty = false;
  const extras = new Map(), extraInitial = new Map(), extraClears = new Map(), localizedClears = new Map();
  const controls = new Map();
  const initialValues = new Map();
  const sourceLabels = new Map();
  const effectiveLabels = new Map();

  function changes() {
    if (!snapshot) return {};
    const changed = {};
    for (const {key} of FIELDS) {
      const value = controls.get(key).value;
      // A blank untouched null stays omitted; clearing a previously nonempty value sends null.
      if (value !== initialValues.get(key)) changed[key] = value === '' ? null : value;
    }
    return changed;
  }

  function extendedChanges() {
    const patch = {};
    for (const field of extraFields) {
      if (field.path[0] === 'custom' && localizedClears.get(field.path[1])?.checked) continue;
      const explicitNull = extraClears.get(field.key)?.checked;
      const value = explicitNull ? null : extras.get(field.key).read();
      if ((explicitNull && (!hasPath(snapshot.extended, field.path) || readPath(snapshot.extended, field.path) !== null)) || JSON.stringify(value) !== extraInitial.get(field.key)) writePath(patch, field.path, value);
    }
    for (const [id,control] of localizedClears) if (control.checked && snapshot.extended?.custom?.[id] !== null) writePath(patch,['custom',id],null);
    return patch;
  }

  function dirty() { return reconcileDirty || Object.keys(changes()).length > 0 || Object.keys(extendedChanges()).length > 0; }

  function update() {
    if (!root) return;
    root.setAttribute('aria-busy', String(pending));
    for (const control of controls.values()) control.disabled = pending || blocked || !snapshot || snapshot.editable !== true;
    for (const field of extraFields) {
      const rootClear = field.path[0] === 'custom' && localizedClears.get(field.path[1])?.checked;
      extras.get(field.key).disable(pending || blocked || !snapshot || snapshot.editable !== true || extraClears.get(field.key)?.checked || rootClear);
    }
    for (const control of [...extraClears.values(),...localizedClears.values()]) control.disabled = pending || blocked || !snapshot || snapshot.editable !== true;
    saveButton.disabled = pending || blocked || !snapshot || snapshot.editable !== true || !dirty();
    cancelButton.disabled = pending;
    reloadButton.disabled = pending;
    if (reconcileOpen) reconcileOpen.disabled = pending;
  }

  function say(text, error = false) {
    message.textContent = text;
    message.classList.toggle('error', error);
  }

  function canLeave() {
    if (pending) return false;
    return !dirty() || window.confirm('Có thay đổi nội dung chưa lưu. Bỏ các thay đổi này?');
  }

  function validate(data) {
    if (!data || data.placeId?.toLowerCase() !== placeId.toLowerCase() || !Number.isInteger(data.revision) || data.revision < 0 || typeof data.baseHash !== 'string' || !data.baseHash) {
      throw new Error('Phản hồi nội dung không hợp lệ. Hãy tải lại.');
    }
    for (const group of ['source', 'effective']) {
      if (!data[group] || FIELDS.some(({key}) => !Object.hasOwn(data[group], key) || (data[group][key] !== null && typeof data[group][key] !== 'string'))) {
        throw new Error('Phản hồi nội dung không đầy đủ. Hãy tải lại.');
      }
    }
    return data;
  }

  function apply(data) {
    snapshot = validate(data);
    blocked = false;
    for (const {key} of FIELDS) {
      controls.get(key).value = snapshot.effective[key] ?? '';
      // Browser text controls normalize CRLF and input newlines. Compare to that rendered baseline,
      // so untouched source text is omitted rather than silently normalized in the saved override.
      initialValues.set(key, controls.get(key).value);
      sourceLabels.get(key).textContent = `Dữ liệu nguồn: ${display(snapshot.source[key])}`;
      effectiveLabels.get(key).textContent = `Hiệu lực bản nháp đã đọc: ${display(snapshot.effective[key])}${snapshot.overrides ? Object.hasOwn(snapshot.overrides, key) ? `; Ghi đè: ${display(snapshot.overrides[key])}` : '; Chưa ghi đè; dùng nguồn' : ''}`;
    }
    renderExtras();
  }

  function renderExtras() {
    extraGrid.replaceChildren();extras.clear();extraInitial.clear();extraClears.clear();localizedClears.clear();extraFields = profileFields(snapshot.registry);
    if (extraFields.length) {const heading=element('h4', 'Nội dung theo cấu hình hồ sơ');heading.style.gridColumn='1 / -1';extraGrid.appendChild(heading);}
    const localeCodes = {VN:'vi',EN:'en',ZH:'zh',JA:'ja',KO:'ko'};
    for (const {key} of FIELDS) {
      const match = /^(?:Information|LocationDetail_)?(VN|VI|EN|ZH|JA|KO)$/.exec(key);
      if (!match) continue;
      const locale = snapshot.registry?.locales?.find(item => item.code === localeCodes[match[1] === 'VI' ? 'VN' : match[1]] || item.aliases?.includes(localeCodes[match[1]]));
      if (locale) document.getElementById(`place-content-label-${key}`).textContent = `${key.startsWith('Information') ? 'Mô tả' : key.startsWith('LocationDetail_') ? 'Vị trí' : 'Tên'} — ${locale.label}`;
    }
    for (const field of extraFields) {
      const wrapper = element('div'),id = `place-content-${field.key.replaceAll('.', '-')}`;
      const label = element('label', field.label);label.id = id + '-label';
      const control = createProfileControl(field, id);label.htmlFor = control.primary.id;
      for (const input of control.inputs) input.setAttribute('aria-labelledby', label.id);
      const own = hasPath(snapshot.extended, field.path),value = readPath(snapshot.extended, field.path);
      control.write(value);extras.set(field.key, control);extraInitial.set(field.key, JSON.stringify(control.read()));
      const provenance = element('p', `Nguồn nhập: không có trường này. Hiệu lực riêng: ${display(value ?? null)}; ${own ? `Ghi đè: ${value === null ? 'Trống (null)' : typeof value === 'object' ? 'Giá trị đã nhập' : value}` : 'Chưa ghi đè'}`, 'field-help');
      provenance.style.overflowWrap = 'anywhere';
      const clearLabel = element('label','Đặt trống khi lưu (null), không dùng dự phòng','toggle-line'),clear = element('input');clear.type = 'checkbox';clear.id = id + '-clear';clearLabel.htmlFor = clear.id;clearLabel.prepend(clear);extraClears.set(field.key,clear);clear.addEventListener('change',update);
      wrapper.append(label,control.element,provenance,clearLabel);extraGrid.appendChild(wrapper);
      const resolved = field.path[0] === 'locales' ? snapshot.localized?.[field.path[1]]?.[field.path[2]] : null;
      if (resolved?.inherited) wrapper.appendChild(element('p', `Hiển thị dự phòng từ ${resolved.resolvedLocale}: ${display(resolved.value)}. Giá trị dự phòng không được tự lưu vào trường này.`, 'field-help'));
    }
    for (const field of snapshot.registry?.fields || []) if (field.type === 'localizedText') {
      const label = element('label',`Đặt toàn bộ “${field.label}” thành trống (null)`,'toggle-line'),clear = element('input');clear.type = 'checkbox';clear.id = `place-content-custom-${field.id}-clear-all`;label.htmlFor = clear.id;label.prepend(clear);localizedClears.set(field.id,clear);clear.addEventListener('change',update);extraGrid.appendChild(label);
      if (snapshot.extended?.custom?.[field.id] === null) extraGrid.appendChild(element('p',`${field.label}: Ghi đè toàn bộ bằng trống (null).`,'field-help'));
    }
    if (reconcileOpen) reconcileOpen.hidden = !Object.keys(snapshot.overrides || {}).length && !extraFields.some(field=>hasPath(snapshot.extended,field.path)) && !Object.keys(snapshot.extended?.custom || {}).length;
    const completeness = snapshot.completeness;
    completenessNode.textContent = completeness ? completeness.missing?.length
      ? `Nội dung bắt buộc còn thiếu: ${completeness.missing.join(', ')}. Không tự tạo bản dịch.`
      : 'Đã có các giá trị bắt buộc theo cấu hình hiện tại. Không xác nhận nội dung đã được dịch hay kiểm duyệt.' : '';
  }

  async function openReconcile() {
    if (pending || !canLeave()) return;
    const token = ++generation;pending = true;update();say('Đang đọc nguồn và bản nháp để đối chiếu…');
    try {
      const path = `/admin/places/${encodeURIComponent(placeId)}/content/reconcile?sourceKey=${SOURCE_KEY}`;
      const data = await request(path);if (token !== generation || !root) return;
      let registry = snapshot?.registry || data.registry;
      if (!registry) {const config = await request('/admin/place-profile-registry');if (token !== generation || !root) return;registry = config.registry;}
      reconcileRoot.replaceChildren(reconcileOpen,element('h4', 'Đối chiếu từng giá trị đã ghi đè'),element('p', 'Không có bản nguồn cũ để so sánh ba chiều. Hãy chọn rõ cho từng giá trị. Dùng nguồn hiện tại sẽ bỏ ghi đè; nội dung chưa lưu trong biểu mẫu không tự đưa vào đề xuất.', 'field-help'));
      const decisions = new Map();let preview = null;
      const formNode = element('form');formNode.addEventListener('submit', event => event.preventDefault());
      for (const [index, key] of data.overriddenFields.entries()) {
        const row = element('div');row.append(element('strong', key),element('p', `Nguồn hiện tại: ${JSON.stringify(data.currentSource[key] ?? null)}`),element('p', `Bản nháp đã lưu: ${JSON.stringify(data.draft[key] ?? null)}`));
        const label = element('label', 'Cách xử lý');label.htmlFor = `place-reconcile-choice-${index}`;
        const select = element('select');select.id = label.htmlFor;
        for (const [value,text] of [['','Chọn cách xử lý'],['keep-draft','Giữ bản nháp đã lưu'],['use-current-source','Dùng nguồn hiện tại, bỏ ghi đè'],['new-value','Nhập giá trị mới']]) select.add(new Option(text,value));
        row.append(label,select);
        const field = FIELDS.find(item => item.key === key) || profileFields(registry).find(item => item.key === key);
        const localized = key.startsWith('custom.') && registry?.fields?.find(item => item.id === key.slice(7) && item.type === 'localizedText');
        const controlsForValue = [];
        if (localized) {
          for (const locale of registry.locales) {
            const control = createProfileControl({type:'text',maxLength:localized.maxLength || 20000,multiline:true},`place-reconcile-value-${index}-${locale.code}`);
            row.append(element('label',locale.label),control.element);control.write(data.draft[key]?.[locale.code]);controlsForValue.push({locale:locale.code,control});
          }
        } else if (field) {
          const control = createProfileControl({...field,type:field.type || 'text',maxLength:field.maxLength || field.max},`place-reconcile-value-${index}`);
          control.write(data.draft[key]);row.appendChild(control.element);controlsForValue.push({control});
        } else select.options[3].disabled = true;
        for (const {control} of controlsForValue) control.disable(true);
        decisions.set(key,{select,controls:controlsForValue});
        select.addEventListener('change', () => {for (const {control} of controlsForValue) control.disable(select.value !== 'new-value');changed();});
        for (const {control} of controlsForValue) control.element.addEventListener('input', () => changed());formNode.appendChild(row);
      }
      const actions = element('div', undefined, 'form-actions'),previewButton = element('button','Xem trước đối chiếu','secondary-button'),applyButton = element('button','Áp dụng đối chiếu đã xem','primary-button');
      previewButton.id = 'place-reconcile-preview';applyButton.id = 'place-reconcile-apply';previewButton.type = applyButton.type = 'button';
      const result = element('div');result.id = 'place-reconcile-result';actions.append(previewButton,applyButton);formNode.append(actions,result);reconcileRoot.appendChild(formNode);
      const collect = () => Object.fromEntries(Array.from(decisions,([key,item]) => {
        const value = item.controls.length && item.controls[0].locale ? Object.fromEntries(item.controls.map(({locale,control}) => [locale,control.read()])) : item.controls[0]?.control.read();
        return [key,item.select.value === 'new-value' ? {action:'new-value',value} : {action:item.select.value}];
      }));
      function changed() {preview = null;reconcileDirty = true;result.replaceChildren();refresh();}
      function refresh() {
        for (const item of decisions.values()) {item.select.disabled = pending;for (const {control} of item.controls) control.disable(pending || item.select.value !== 'new-value');}
        previewButton.disabled = pending || Array.from(decisions.values()).some(item => !item.select.value);
        applyButton.disabled = pending || !preview?.complete;
      }
      previewButton.addEventListener('click', async () => {
        if (pending || Array.from(decisions.values()).some(item => !item.select.value || (item.select.value === 'new-value' && item.controls.some(({control}) => !control.valid())))) return;
        const current = ++generation;pending = true;update();refresh();
        try {
          const proposal = await request(path.replace('/reconcile?', '/reconcile/preview?'),{method:'POST',body:JSON.stringify({decisions:collect(),expectedContext:data.context})});
          if (current !== generation || !root) return;
          preview = proposal;result.replaceChildren(element('p', 'Đề xuất đã được kiểm tra. Hãy xem các giá trị trước khi áp dụng.'));
          for (const [key,decision] of Object.entries(proposal.decisions)) result.appendChild(element('p',`${key}: ${decision.action}${Object.hasOwn(decision,'value') ? ` — ${JSON.stringify(decision.value)}` : ''}`));
        } catch (error) {if (current === generation && root) {preview = null;result.textContent = `Không xem trước được${error.status ? ` (${error.status})` : ''}. Hãy đọc lại nguồn trước khi tiếp tục.`;}}
        finally {if (current === generation && root) {pending = false;update();refresh();}}
      });
      applyButton.addEventListener('click', async () => {
        if (pending || !preview?.complete) return;
        const current = ++generation;pending = true;update();refresh();
        try {
          const ack = await request(path.replace('/reconcile?', '/reconcile/apply?'),{method:'POST',body:JSON.stringify({previewHash:preview.previewHash,expectedContext:preview.context,decisions:preview.decisions})});
          if (current !== generation || !root) return;
          const readback = await request(url());if (current !== generation || !root) return;
          validate(ack);validate(readback);
          if (readback.revision !== ack.revision || readback.baseHash !== ack.baseHash || JSON.stringify(readback.effective) !== JSON.stringify(ack.effective) || JSON.stringify(readback.extended) !== JSON.stringify(ack.extended)) throw Error('Nội dung thay đổi khi đọc lại.');
          apply(readback);reconcileDirty = false;reconcileRoot.replaceChildren(reconcileOpen);reconcileOpen.hidden = true;say('Đã đối chiếu và đọc lại nội dung.');
        } catch (error) {if (current === generation && root) {preview = null;say(`Chưa xác minh được đối chiếu${error.status ? ` (${error.status})` : ''}. Giữ các lựa chọn; hãy đọc lại trước khi thử tiếp.`,true);}}
        finally {if (current === generation && root) {pending = false;update();refresh();}}
      });
      pending = false;update();refresh();say('Đã đọc nguồn hiện tại và bản nháp. Chưa áp dụng thay đổi.');
    } catch (error) {if (token === generation && root) {pending = false;update();say(`Không đọc được đối chiếu${error.status ? ` (${error.status})` : ''}.`,true);}}
  }

  function url() { return `/admin/places/${encodeURIComponent(placeId)}/content?sourceKey=${SOURCE_KEY}`; }

  function failure(error, {afterSave = false} = {}) {
    const status = error.status;
    if (status === 401 || status === 403) {
      blocked = true;
      say(`Nội dung chỉ đọc (${status}). Không có quyền chỉnh sửa hoặc phiên đăng nhập đã hết hạn.`, true);
    } else if (status === 409) {
      blocked = true;
      say(error.code === 'SOURCE_CONTENT_DRIFT'
        ? 'Xung đột 409: Nguồn đã thay đổi; bản nháp cần đối chiếu lại trước khi chỉnh sửa. Tải lại không tự giải quyết. Dùng nút “Đối chiếu nguồn và bản nháp” để chọn cách xử lý từng giá trị đã lưu. Các sửa đổi chưa lưu vẫn được giữ; không tự ghi đè hoặc tự hợp nhất nguồn.'
        : 'Xung đột 409: nguồn hoặc bản nháp đã thay đổi. Các sửa đổi của bạn vẫn được giữ; dùng “Tải lại nội dung” để bỏ sửa đổi và đọc bản mới. Không tự ghi đè.', true);
      if (error.code === 'SOURCE_CONTENT_DRIFT' && reconcileOpen) reconcileOpen.hidden = false;
    } else {
      // Once PATCH has been sent, a transport/readback failure is ambiguous. Require GET before another PATCH.
      blocked = true;
      say(afterSave
        ? `Chưa xác minh được lưu/đọc lại${status ? ` (${status})` : ''}. Sửa đổi vẫn được giữ. Hãy tải lại nội dung trước khi lưu tiếp.`
        : `Không tải được nội dung${status ? ` (${status})` : ''}. ${error.message || 'Hãy thử tải lại.'}`, true);
    }
  }

  async function reload({initial = false} = {}) {
    if (pending || (!initial && !canLeave())) return;
    const token = ++generation;
    pending = true; say('Đang tải nội dung…'); update();
    try {
      const data = await request(url());
      if (token !== generation || !root) return;
      apply(data);
      say(snapshot.editable === true ? `Đã tải bản nháp · Phiên bản ${snapshot.revision}.` : 'Nội dung chỉ đọc.');
    } catch (error) {
      if (token !== generation || !root) return;
      failure(error);
    } finally {
      if (token === generation && root) {pending = false; update();}
    }
  }

  async function save(event) {
    event.preventDefault();
    if (pending || blocked || !snapshot || snapshot.editable !== true || !dirty() || !form.reportValidity() || Array.from(extras.values()).some(control => !control.valid())) return;
    const token = ++generation;
    const path = url();
    const legacy = changes(), extended = extendedChanges();
    const payload = {expectedRevision: snapshot.revision, expectedBaseHash: snapshot.baseHash};
    if (Object.keys(legacy).length) payload.changes = legacy;
    if (Object.keys(extended).length) {payload.extendedChanges = extended; payload.expectedRegistryRevision = snapshot.registryRevision;}
    pending = true; say('Đang lưu bản nháp…'); update();
    try {
      const acknowledgement = await request(path, {method: 'PATCH', body: JSON.stringify(payload)});
      if (token !== generation || !root) return;
      validate(acknowledgement);
      if (acknowledgement.revision !== payload.expectedRevision + 1 || Object.entries(payload.changes || {}).some(([key, value]) => acknowledgement.effective[key] !== value) || extraFields.some(field => hasPath(extended, field.path) && JSON.stringify(readPath(acknowledgement.extended, field.path)) !== JSON.stringify(readPath(extended, field.path)))) {
        throw new Error('Phản hồi lưu không khớp các sửa đổi đã gửi.');
      }
      say('Đã gửi lưu. Đang đọc lại để xác minh…');
      const data = await request(path);
      if (token !== generation || !root) return;
      validate(data);
      if (data.revision !== acknowledgement.revision || data.baseHash !== acknowledgement.baseHash || data.registryRevision !== acknowledgement.registryRevision || JSON.stringify(data.extended) !== JSON.stringify(acknowledgement.extended) || FIELDS.some(({key}) => data.effective[key] !== acknowledgement.effective[key])) {
        const error = new Error('Nội dung thay đổi trong khi đọc lại.');
        error.status = 409;
        throw error;
      }
      apply(data);
      say(`Đã lưu và xác minh bản nháp · Phiên bản ${snapshot.revision}.`);
    } catch (error) {
      if (token !== generation || !root) return;
      failure(error, {afterSave: true});
    } finally {
      if (token === generation && root) {pending = false; update();}
    }
  }

  function invalidate() {
    generation++;
    snapshot = null; placeId = null; pending = false; blocked = false;
    reconcileDirty = false;extraFields = [];extras.clear();extraInitial.clear();extraClears.clear();localizedClears.clear();
    root?.remove(); root = null;
    controls.clear(); initialValues.clear(); sourceLabels.clear(); effectiveLabels.clear();
  }

  function open(id) {
    invalidate(); placeId = id;
    root = element('section'); root.id = 'place-content-editor';
    root.setAttribute('aria-labelledby', 'place-content-heading');
    const heading = element('h3', 'Chỉnh sửa nội dung'); heading.id = 'place-content-heading';
    root.append(heading, element('p', 'Danh sách và hồ sơ phía trên hiển thị tên từ nguồn hiện tại. Biểu mẫu hiển thị nội dung hiệu lực của bản nháp. Bản nháp chỉ áp dụng thông qua quy trình phát hành nội dung.', 'field-help'),
      element('p', 'Chỉ gửi các trường đã thay đổi. Xóa một giá trị rồi lưu sẽ đặt null (trống), không lấy lại giá trị nguồn. Trường không đổi được bỏ qua.', 'field-help'));
    completenessNode = element('p', '', 'field-help');completenessNode.id = 'place-profile-completeness';root.appendChild(completenessNode);
    form = element('form'); form.id = 'place-content-form';
    const grid = element('div', undefined, 'form-grid two');
    for (const {key, label, max, multiline} of FIELDS) {
      const wrapper = element('div');
      const labelNode = element('label', label); labelNode.id = `place-content-label-${key}`;
      labelNode.htmlFor = `place-content-${key}`;
      const input = element(multiline ? 'textarea' : 'input');
      input.id = `place-content-${key}`; input.name = key; input.maxLength = max;
      if (multiline) input.rows = 3;
      else input.type = 'text';
      input.setAttribute('aria-labelledby', labelNode.id);
      const sourceLabel = element('p', 'Dữ liệu nguồn: Chưa tải', 'field-help'); sourceLabel.id = `place-content-source-${key}`;
      const effectiveLabel = element('p', 'Hiệu lực bản nháp: Chưa tải', 'field-help'); effectiveLabel.id = `place-content-effective-${key}`;
      sourceLabel.style.overflowWrap = effectiveLabel.style.overflowWrap = 'anywhere';
      sourceLabel.style.whiteSpace = effectiveLabel.style.whiteSpace = 'pre-wrap';
      input.setAttribute('aria-describedby', `${sourceLabel.id} ${effectiveLabel.id}`);
      wrapper.append(labelNode, input, sourceLabel, effectiveLabel); grid.appendChild(wrapper);
      controls.set(key, input); sourceLabels.set(key, sourceLabel); effectiveLabels.set(key, effectiveLabel);
    }
    const actions = element('div', undefined, 'form-actions');
    saveButton = element('button', 'Lưu bản nháp', 'primary-button'); saveButton.type = 'submit';
    cancelButton = element('button', 'Hủy chỉnh sửa', 'secondary-button'); cancelButton.type = 'button'; cancelButton.id = 'place-content-cancel';
    reloadButton = element('button', 'Tải lại nội dung', 'secondary-button'); reloadButton.type = 'button';
    actions.append(saveButton, cancelButton, reloadButton);
    message = element('p', undefined, 'form-message'); message.id = 'place-content-message'; message.setAttribute('role', 'status');
    extraGrid = element('div', undefined, 'form-grid two');extraGrid.id = 'place-content-extended';
    form.append(grid, extraGrid, actions, message); root.appendChild(form);
    reconcileRoot = element('section');reconcileRoot.id = 'place-reconcile';
    reconcileOpen = element('button', 'Đối chiếu nguồn và bản nháp', 'secondary-button');reconcileOpen.id = 'place-reconcile-open';reconcileOpen.type = 'button';reconcileOpen.hidden = true;
    reconcileOpen.addEventListener('click', () => void openReconcile());reconcileRoot.appendChild(reconcileOpen);root.appendChild(reconcileRoot);container.appendChild(root);
    form.addEventListener('input', update);
    form.addEventListener('submit', event => void save(event));
    cancelButton.addEventListener('click', onCancel);
    reloadButton.addEventListener('click', () => void reload());
    void reload({initial: true});
  }

  window.addEventListener('beforeunload', event => {
    if (!dirty() && !pending) return;
    event.preventDefault(); event.returnValue = '';
  });
  return {open, invalidate, canLeave};
}
