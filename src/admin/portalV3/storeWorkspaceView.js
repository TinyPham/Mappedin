import {mountCampaignEditor} from './commerceEditor.js';

const base = '/admin/v3/store-workspace';
const campaignActions = [['submit', 'Gửi duyệt'], ['publish', 'Tự đăng']];
const campaignStates = {pending: 'Chờ duyệt', published: 'Đã đăng', rejected: 'Đã từ chối'};
const publicationErrors = {
  STORE_CHANNEL_UNPUBLISHED: 'Kênh đã chọn chưa có bản phát hành bản đồ.',
  STORE_NOT_PUBLISHED: 'Một cửa hàng chưa có mặt trên bản phát hành đang hoạt động của kênh đã chọn.',
  STORE_CHANNEL_NO_CAMPAIGNS: 'Kênh đã chọn đang tắt hiển thị ưu đãi.'
};
const staleCodes = new Set(['REVISION_CHANGED', 'SOURCE_CHANGED', 'REVIEW_CHANGED']);

function errorMessage(error) {
  if (staleCodes.has(error.code)) return 'Dữ liệu đã thay đổi. Hãy tải lại không gian cửa hàng trước khi thử lại.';
  if (error.message && error.message !== `Request failed (${error.status})`) return error.message;
  return publicationErrors[error.code] ?? 'Không hoàn tất được thao tác.';
}

function element(parent, tag, text, properties) {
  const node = Object.assign(parent.ownerDocument.createElement(tag), properties);
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

function button(parent, label, action, {primary = false, type = 'button'} = {}) {
  const node = element(parent, 'button', label, {type, className: primary ? 'primary-button' : 'secondary-button'});
  if (action) node.addEventListener('click', action);
  return node;
}

function field(parent, label, properties, tag = 'input') {
  return element(element(parent, 'label', label), tag, undefined, properties);
}

function createStatus(parent) {
  const status = element(parent, 'p', '', {className: 'form-message'});
  status.setAttribute('role', 'status');
  return (value = '', error = false) => {
    if (!status.isConnected) return false;
    status.textContent = value;
    status.classList.toggle('error', error);
    return true;
  };
}

function profileChanges(place, fields) {
  const value = {};
  for (const [key, input] of [['names', fields.name], ['descriptions', fields.description]]) {
    const current = place[key]?.vi ?? '';
    if (input.value.trim() !== current.trim()) value[key] = {vi: input.value.trim() || null};
  }
  if (fields.phone.value.trim() !== (place.phone ?? '').trim()) value.phone = fields.phone.value.trim() || null;
  return value;
}

export function mountStoreWorkspace(root, {request}) {
  const get = path => request(base + path);
  const post = (path, value) => request(base + path, {method: 'POST', body: JSON.stringify(value)});
  let disposed = false;
  let busy = false;
  const message = createStatus(root);
  const content = element(root, 'fieldset', undefined, {className: 'store-settings-fields stack-form'});
  const controls = element(content, 'div', undefined, {className: 'form-actions'});
  button(controls, 'Tải lại không gian cửa hàng', () => void run(load));
  const placesPanel = element(content, 'article', undefined, {className: 'panel-card stack-form'});
  element(placesPanel, 'h2', 'Hồ sơ cửa hàng');
  const placesList = element(placesPanel, 'ul', undefined, {className: 'store-workspace-list'});
  const profileEditor = element(placesPanel, 'div');
  const campaignsPanel = element(content, 'article', undefined, {className: 'panel-card stack-form'});
  const campaignsToolbar = element(campaignsPanel, 'div', undefined, {className: 'section-toolbar'});
  element(campaignsToolbar, 'h2', 'Chiến dịch');
  const campaignControls = element(campaignsToolbar, 'div');
  const campaignsList = element(campaignsPanel, 'ul', undefined, {className: 'store-workspace-list'});
  const campaignEditor = element(campaignsPanel, 'div');
  let places = [];

  async function run(work, feedback = message) {
    if (disposed || busy) return;
    content.disabled = busy = true;
    feedback('Đang xử lý…');
    try {
      const result = await work();
      if (!disposed) message(result);
    } catch (error) {
      if (!disposed) {
        const value = errorMessage(error);
        if (!feedback(value, true)) message(value, true);
      }
    } finally {
      if (!disposed) content.disabled = busy = false;
    }
  }

  async function openProfile(item, scroll = true) {
    const path = '/places/' + encodeURIComponent(item.id);
    const {place, sourceHash} = await get(path);
    if (disposed) return;
    campaignEditor.replaceChildren();
    profileEditor.replaceChildren();
    const editable = item.actions.includes('place:edit');
    const form = element(profileEditor, 'form', undefined, {className: 'store-workspace-editor stack-form'});
    element(form, 'h3', item.name);
    const name = field(form, 'Tên cửa hàng', {value: place.names?.vi ?? '', maxLength: 500, readOnly: !editable});
    const description = field(form, 'Mô tả', {value: place.descriptions?.vi ?? '', rows: 4,
      maxLength: 20000, readOnly: !editable}, 'textarea');
    const phone = field(form, 'Điện thoại', {type: 'tel', value: place.phone ?? '', maxLength: 200, readOnly: !editable});
    const toolbar = element(form, 'div', undefined, {className: 'form-actions'});
    if (editable) {
      const save = button(toolbar, 'Lưu hồ sơ', null, {type: 'submit', primary: true});
      const fields = {name, description, phone};
      save.disabled = true;
      form.addEventListener('input', () => {
        save.disabled = Object.keys(profileChanges(place, fields)).length === 0;
      });
      form.addEventListener('submit', event => {
        event.preventDefault();
        const value = profileChanges(place, fields);
        if (!Object.keys(value).length) return;
        void run(async () => {
          await post(path, {expectedRevision: place.revision, sourceHash, value});
          if (!disposed) {
            profileEditor.replaceChildren();
            await load();
            const updated = places.find(({id}) => id === item.id);
            if (!disposed && updated) await openProfile(updated, false);
          }
          return 'Đã lưu hồ sơ cửa hàng.';
        });
      });
    } else {
      form.addEventListener('submit', event => event.preventDefault());
    }
    button(toolbar, 'Đóng hồ sơ', () => profileEditor.replaceChildren());
    if (scroll) form.scrollIntoView?.({block: 'nearest'});
  }

  function eligiblePlaces(record) {
    const previous = [...new Set([...(record?.value.placeIds ?? []), ...(record?.coveredPlaceIds ?? [])])];
    return new Map(campaignActions.flatMap(([action]) => {
      const eligible = places.filter(place => place.actions.includes('campaign:' + action));
      const ids = new Set(eligible.map(place => place.id));
      return ids.size && previous.every(id => ids.has(id)) ? [[action, ids]] : [];
    }));
  }

  function openCampaign(record, eligibility) {
    profileEditor.replaceChildren();
    campaignEditor.replaceChildren();
    message();
    const editable = eligibility.size > 0;
    const form = element(campaignEditor, 'form', undefined, {className: 'store-workspace-editor stack-form'});
    element(form, 'h3', record?.value.name ?? 'Tạo chiến dịch');
    const fields = element(form, 'fieldset', undefined, {className: 'store-settings-fields', disabled: !editable});
    const visibleIds = new Set(editable ? [...eligibility.values()].flatMap(ids => [...ids]) : record.value.placeIds);
    const editor = mountCampaignEditor(fields, {value: record?.value ?? {enabled: true},
      places: places.filter(({id}) => visibleIds.has(id))});
    // Scoped campaigns use direct store content and the API excludes assets and sponsorship.
    fields.querySelector('[name="assetId"]').closest('fieldset').hidden = true;
    fields.querySelector('[name="sponsored"]').closest('label').hidden = true;
    const toolbar = element(form, 'div', undefined, {className: 'form-actions'});
    if (editable) {
      const feedback = createStatus(form);
      const all = eligibility.values().next().value;
      const placeInputs = [...fields.querySelectorAll('input[name="placeIds"]')];
      const submits = new Map();
      const canAct = (action, ids) => ids.length > 0 && ids.every(id => eligibility.get(action)?.has(id));
      function syncActions() {
        const selected = placeInputs.filter(input => input.checked).map(input => input.value);
        for (const [action, submit] of submits) submit.disabled = !canAct(action, selected);
      }
      const picker = placeInputs[0].closest('fieldset');
      const pickerActions = element(picker, 'div', undefined, {className: 'form-actions'});
      const selectAll = (label, ids) => button(pickerActions, label, () => {
        for (const input of placeInputs) input.checked = ids.has(input.value);
        syncActions();
      });
      const publishable = eligibility.get('publish');
      if (eligibility.size === 2 && (publishable.size !== all.size || [...all].some(id => !publishable.has(id)))) {
        selectAll('Chọn tất cả cửa hàng được giao để gửi duyệt', eligibility.get('submit'));
        selectAll('Chọn tất cả cửa hàng được giao để tự đăng', publishable);
      } else {
        selectAll('Chọn tất cả cửa hàng được giao', all);
      }
      for (const [action, label] of campaignActions) {
        if (eligibility.has(action)) {
          submits.set(action, button(toolbar, label, null, {type: 'submit', primary: submits.size === 0}));
        }
      }
      form.addEventListener('change', syncActions);
      syncActions();
      form.addEventListener('submit', event => {
        event.preventDefault();
        const action = [...submits].find(([, submit]) => submit === event.submitter)?.[0];
        if (!action) return;
        void run(async () => {
          const value = editor.getValue();
          if (!canAct(action, value.placeIds)) throw Error('Chọn cửa hàng được cấp quyền cho thao tác này.');
          await post('/campaigns', {id: record?.id ?? null, expectedRevision: record?.revision ?? 0, value, action});
          if (!disposed) {
            campaignEditor.replaceChildren();
            await load();
          }
          return action === 'submit' ? 'Đã gửi chiến dịch để duyệt.' : 'Đã đăng chiến dịch.';
        }, feedback);
      });
    } else {
      form.addEventListener('submit', event => event.preventDefault());
    }
    button(toolbar, 'Đóng chiến dịch', () => campaignEditor.replaceChildren());
    form.scrollIntoView?.({block: 'nearest'});
  }

  function listItem(list, name, details) {
    const row = element(list, 'li');
    const label = element(row, 'div');
    element(label, 'strong', name);
    if (details) element(label, 'p', details, {className: 'field-help'});
    return element(row, 'div', undefined, {className: 'form-actions'});
  }

  async function load() {
    const data = await get('');
    if (disposed) return;
    places = data.places;
    for (const node of [placesList, profileEditor, campaignControls, campaignsList, campaignEditor]) node.replaceChildren();
    for (const place of places) {
      const toolbar = listItem(placesList, place.name);
      button(toolbar, place.actions.includes('place:edit') ? 'Sửa hồ sơ' : 'Xem hồ sơ', () => void run(() => openProfile(place)));
    }
    if (!places.length) element(placesList, 'li', 'Chưa có cửa hàng được giao.', {className: 'empty-state'});
    const newEligibility = eligiblePlaces(null);
    if (newEligibility.size) button(campaignControls, 'Tạo chiến dịch', () => openCampaign(null, newEligibility), {primary: true});
    for (const record of data.campaigns) {
      const published = record.publishedRevision == null ? '' : ` · Bản đã đăng: ${record.publishedRevision}`;
      const toolbar = listItem(campaignsList, record.value.name, (campaignStates[record.status] ?? record.status) + published);
      const eligibility = eligiblePlaces(record);
      button(toolbar, eligibility.size ? 'Sửa chiến dịch' : 'Xem chiến dịch', () => openCampaign(record, eligibility));
      if (data.canReview === true && record.status === 'pending') {
        for (const [action, label] of [['approve', 'Duyệt chiến dịch'], ['reject', 'Từ chối chiến dịch']]) {
          button(toolbar, label, () => void run(async () => {
            await post('/campaigns/' + encodeURIComponent(record.id) + '/review', {expectedRevision: record.revision, action});
            if (!disposed) await load();
            return action === 'approve' ? 'Đã duyệt chiến dịch.' : 'Đã từ chối chiến dịch.';
          }));
        }
      }
    }
    if (!data.campaigns.length) element(campaignsList, 'li', 'Chưa có chiến dịch.', {className: 'empty-state'});
  }

  void run(load);
  return () => {disposed = true; root.replaceChildren();};
}
