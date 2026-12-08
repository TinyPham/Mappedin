import {bindSelectAllChannels} from './channelSelection.js';

const kinds = [
  ['featured', 'Nổi bật'],
  ['sale', 'Khuyến mãi'],
  ['new', 'Mới'],
  ['event', 'Sự kiện']
];
const channels = [
  ['web', 'Trang web'],
  ['kiosk', 'Màn hình kiosk'],
  ['mobile', 'Thiết bị di động']
];
const languages = [
  ['vi', 'Tiếng Việt'],
  ['en', 'Tiếng Anh'],
  ['zh', 'Tiếng Trung'],
  ['ja', 'Tiếng Nhật'],
  ['ko', 'Tiếng Hàn']
];
const vietnamOffset = 7 * 60 * 60 * 1000;

function element(parent, tag, text) {
  const node = parent.ownerDocument.createElement(tag);
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

function editorRoot(container) {
  container.replaceChildren();
  const root = element(container, 'div');
  root.className = 'form-grid';
  root.lang = 'vi';
  return root;
}

function group(parent, title) {
  const fieldset = element(parent, 'fieldset');
  element(fieldset, 'legend', title);
  const fields = element(fieldset, 'div');
  fields.className = 'form-grid';
  return fields;
}

function control(parent, label, name, attributes = {}, tag = 'input') {
  const wrapper = element(parent, 'label', label);
  return Object.assign(element(wrapper, tag), {name, ...attributes});
}

function checkbox(parent, label, name, checked, value = 'on') {
  const wrapper = element(parent, 'label');
  wrapper.className = 'toggle-line';
  const input = Object.assign(element(wrapper, 'input'), {type: 'checkbox', name, checked, value});
  wrapper.append(label);
  return input;
}

function optionalText(input) {
  return input.value.trim() || undefined;
}

function optionalNumber(input) {
  if (input.value === '' && !input.validity.badInput) return undefined;
  return input.valueAsNumber;
}

function searchText(text) {
  return text.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replaceAll('đ', 'd');
}

export function placePicker(parent, places, selectedIds = []) {
  const fields = group(parent, 'Địa điểm áp dụng');
  const available = new Map();
  for (const place of places) {
    const id = typeof place === 'string' ? place : place?.placeId ?? place?.id;
    if (typeof id !== 'string' || !id || available.has(id)) continue;
    available.set(id, place.label || place.name || id);
  }
  const selected = new Set(selectedIds);
  const ids = new Set([...selected, ...available.keys()]);
  if (!ids.size) {
    element(fields, 'p', 'Chưa có địa điểm để chọn.').className = 'field-help';
    return () => [];
  }
  const filter = control(fields, 'Lọc địa điểm', 'placeFilter', {type: 'search'});
  const rows = [...ids].map(id => {
    const label = available.get(id) || `Địa điểm ngoài danh sách (${id})`;
    const row = element(fields, 'div');
    const input = checkbox(row, label, 'placeIds', selected.has(id), id);
    return {row, input, search: searchText(`${label} ${id}`)};
  });
  const empty = element(fields, 'p', 'Không tìm thấy địa điểm phù hợp.');
  empty.className = 'field-help';
  empty.hidden = true;
  filter.addEventListener('input', () => {
    const query = searchText(filter.value.trim());
    for (const entry of rows) entry.row.hidden = !entry.search.includes(query);
    empty.hidden = rows.some(({row}) => !row.hidden);
  });
  filter.addEventListener('keydown', event => {
    if (event.key === 'Enter') event.preventDefault();
  });
  return () => rows.filter(({input}) => input.checked).map(({input}) => input.value);
}

export function mountPartnerEditor(container, {value, places = []} = {}) {
  value ??= {};
  const root = editorRoot(container);
  const name = control(root, 'Tên đối tác', 'name', {value: value.name ?? '', required: true});
  const brand = control(root, 'Tên thương hiệu', 'brand', {value: value.brand ?? '', required: true});
  const website = control(root, 'Trang web', 'website', {type: 'url', value: value.website ?? ''});
  const publicContact = control(root, 'Liên hệ công khai', 'publicContact', {value: value.publicContact ?? ''});
  const internalContact = control(root, 'Liên hệ nội bộ', 'internalContact', {value: value.internalContact ?? ''});
  const active = checkbox(root, 'Đang hoạt động', 'active', value.active ?? true);
  const readPlaces = placePicker(root, places, value.placeIds);

  return {
    getValue() {
      const websiteValue = optionalText(website);
      const publicValue = optionalText(publicContact);
      const internalValue = optionalText(internalContact);
      return {
        name: name.value.trim(),
        brand: brand.value.trim(),
        placeIds: readPlaces(),
        active: active.checked,
        ...(websiteValue ? {website: websiteValue} : {}),
        ...(publicValue ? {publicContact: publicValue} : {}),
        ...(internalValue ? {internalContact: internalValue} : {})
      };
    }
  };
}

function timeControl(parent, label, name, value) {
  const instant = Date.parse(value);
  const local = Number.isFinite(instant) ? new Date(instant + vietnamOffset).toISOString().slice(0, -1) : '';
  return control(parent, label, name, {type: 'datetime-local', step: '0.001', value: local, required: true});
}

function readTime(input) {
  const instant = input.valueAsNumber - vietnamOffset;
  return Number.isFinite(instant) ? new Date(instant).toISOString() : '';
}

function descriptionEditor(parent, descriptions = {}) {
  const fields = group(parent, 'Mô tả theo ngôn ngữ');
  const standard = new Map(languages.map(([code, label]) =>
    [code, control(fields, label, `description-${code}`, {value: descriptions[code] ?? '', rows: 2}, 'textarea')]));
  const otherFields = element(fields, 'div');
  otherFields.className = 'form-grid';
  const add = element(fields, 'button', 'Thêm ngôn ngữ');
  add.type = 'button';
  add.className = 'secondary-button';
  const additional = new Map();

  function addLanguage(locale = '', description = '') {
    const row = element(otherFields, 'div');
    row.className = 'form-grid';
    const code = control(row, 'Mã ngôn ngữ', 'descriptionLocale', {
      value: locale, maxLength: 35, pattern: '[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*'
    });
    const body = control(row, 'Nội dung mô tả', 'descriptionText', {value: description, rows: 2}, 'textarea');
    const remove = element(row, 'button', 'Xóa ngôn ngữ này');
    remove.type = 'button';
    remove.className = 'secondary-button compact';
    remove.addEventListener('click', () => {
      additional.delete(code);
      row.remove();
      add.focus();
    });
    additional.set(code, body);
    return code;
  }

  for (const [locale, description] of Object.entries(descriptions)) {
    if (!standard.has(locale)) addLanguage(locale, description);
  }
  add.addEventListener('click', () => addLanguage().focus());

  return () => {
    const entries = new Map();
    for (const [locale, input] of standard) {
      const description = optionalText(input);
      if (description) entries.set(locale, description);
    }
    for (const [code, input] of additional) {
      const description = optionalText(input);
      if (!description) continue;
      const locale = code.value.trim().toLowerCase();
      if (!locale) throw new Error('Vui lòng nhập mã ngôn ngữ cho nội dung mô tả.');
      if (entries.has(locale)) throw new Error('Mỗi mã ngôn ngữ chỉ được nhập một mô tả.');
      entries.set(locale, description);
    }
    return entries.size ? Object.fromEntries(entries) : undefined;
  };
}

export function mountCampaignEditor(container, {value, places = []} = {}) {
  value ??= {};
  const root = editorRoot(container);
  const name = control(root, 'Tên chiến dịch', 'name', {value: value.name ?? '', required: true});
  const kind = control(root, 'Loại chiến dịch', 'kind', {}, 'select');
  for (const [key, label] of kinds) element(kind, 'option', label).value = key;
  kind.value = value.kind ?? 'featured';
  const readDescriptions = descriptionEditor(root, value.descriptions);

  const schedule = group(root, 'Lịch hiển thị (giờ Việt Nam, UTC+7)');
  const startsAt = timeControl(schedule, 'Bắt đầu', 'startsAt', value.startsAt);
  const endsAt = timeControl(schedule, 'Kết thúc', 'endsAt', value.endsAt);
  const readPlaces = placePicker(root, places, value.placeIds);
  const channelFields = group(root, 'Kênh hiển thị');
  const allChannels = checkbox(channelFields, 'Tất cả', 'selectAllChannels', false);
  const enabledChannels = new Set(value.channels ?? ['web']);
  const channelControls = new Map(channels.map(([key, label]) =>
    [key, checkbox(channelFields, label, 'channels', enabledChannels.has(key), key)]));
  bindSelectAllChannels(allChannels, [...channelControls.values()]);
  const channelOrder = new Set([...enabledChannels, ...channelControls.keys()]);

  const display = group(root, 'Hiển thị trên bản đồ');
  const priority = control(display, 'Độ ưu tiên', 'priority', {
    type: 'number', step: 'any', value: value.priority ?? 0, required: true
  });
  const minZoom = control(display, 'Mức thu phóng tối thiểu', 'minZoom', {
    type: 'number', min: '0', step: 'any', value: value.minZoom ?? ''
  });
  const maxZoom = control(display, 'Mức thu phóng tối đa', 'maxZoom', {
    type: 'number', min: '0', step: 'any', value: value.maxZoom ?? ''
  });
  const assetFields = group(root, 'Ảnh chiến dịch');
  const assetId = control(assetFields, 'Mã tài nguyên', 'assetId', {value: value.asset?.assetId ?? ''});
  const revision = control(assetFields, 'Phiên bản tài nguyên', 'assetRevision', {
    type: 'number', min: '1', step: '1', value: value.asset?.revision ?? ''
  });
  const ctaUrl = control(root, 'Liên kết hành động', 'ctaUrl', {type: 'url', value: value.ctaUrl ?? ''});
  const sponsored = checkbox(root, 'Nội dung được tài trợ', 'sponsored', value.sponsored ?? false);
  const enabled = checkbox(root, 'Bật chiến dịch', 'enabled', value.enabled ?? false);

  return {
    getValue() {
      const descriptions = readDescriptions();
      const action = optionalText(ctaUrl);
      const assetKey = optionalText(assetId);
      const assetRevision = optionalNumber(revision);
      const minimum = optionalNumber(minZoom);
      const maximum = optionalNumber(maxZoom);
      return {
        name: name.value.trim(),
        kind: kind.value,
        startsAt: readTime(startsAt),
        endsAt: readTime(endsAt),
        placeIds: readPlaces(),
        channels: [...channelOrder].filter(channel => channelControls.get(channel)?.checked),
        priority: priority.valueAsNumber,
        sponsored: sponsored.checked,
        enabled: enabled.checked,
        ...(descriptions ? {descriptions} : {}),
        ...(action ? {ctaUrl: action} : {}),
        ...(assetKey || assetRevision !== undefined ? {asset: {assetId: assetKey ?? '', revision: assetRevision}} : {}),
        ...(minimum !== undefined ? {minZoom: minimum} : {}),
        ...(maximum !== undefined ? {maxZoom: maximum} : {})
      };
    }
  };
}
