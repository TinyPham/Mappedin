const MAX_ITEMS = 20;
const PAGE_SIZE = 25;
const MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOCALE = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i;
const STATUS = { ready: 'Đã duyệt', quarantined: 'Chờ duyệt', rejected: 'Đã từ chối' };
const DEFAULT_LANGUAGES = ['vi', 'en', 'zh', 'ja', 'ko'];
const LANGUAGE_NAMES = new Intl.DisplayNames('vi', { type: 'language' });
const ACCESS_MESSAGES = {
  SAME_ORIGIN_REQUIRED: 'Hãy mở thư viện từ cùng địa chỉ với trang quản trị.',
  WP11_DATABASE_ADMIN_REQUIRED: 'Cần tài khoản quản trị cơ sở dữ liệu để quản lý ảnh.',
  PASSWORD_CHANGE_REQUIRED: 'Hãy đổi mật khẩu trước khi quản lý ảnh.'
};

function languageLabel(key) {
  if (key.toLowerCase() === 'vn') return 'Tiếng Việt (vn)';
  try {
    const name = LANGUAGE_NAMES.of(key);
    return name === key ? key : name.charAt(0).toUpperCase() + name.slice(1);
  } catch {
    return key;
  }
}

function copyItem({ assetId, revision, alt, caption, cover }) {
  return { assetId, revision, ...(alt && { alt: { ...alt } }), ...(caption && { caption: { ...caption } }),
    ...(typeof cover === 'boolean' && { cover }) };
}

function sameRevision(first, second) {
  return first.assetId.toLowerCase() === second.assetId.toLowerCase() && first.revision === second.revision;
}

function isLibraryRevision(record) {
  return typeof record?.assetId === 'string' && ID.test(record.assetId) && Number.isInteger(record.revision) &&
    record.revision > 0 && record.revision <= 2147483647 && Object.hasOwn(STATUS, record.status) && typeof record.label === 'string';
}

function libraryBase(doc, assetBaseUrl) {
  try {
    const url = new URL(assetBaseUrl, doc.location.href);
    if (url.origin === doc.location.origin && /^https?:$/.test(url.protocol) && !url.username && !url.password &&
        !url.search && !url.hash) return url.href.replace(/\/$/, '');
  } catch {
    return null;
  }
  return null;
}

function fileDataUrl(view, file) {
  return new Promise((resolve, reject) => {
    const reader = new view.FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Không thể đọc tệp ảnh.'));
    reader.readAsDataURL(file);
  });
}

function requestId(view) {
  const crypto = view.crypto;
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function mountGalleryEditor(container, { items = [], locale = 'vi', assetBaseUrl = '/api/admin/asset-library' } = {}) {
  const doc = container.ownerDocument;
  const view = doc.defaultView;
  const lifetime = new view.AbortController();
  const { signal } = lifetime;
  const base = libraryBase(doc, assetBaseUrl);
  const values = (items ?? []).map(copyItem);
  const expanded = new WeakSet();
  const records = new Map();
  const revisionKey = item => `${item.assetId.toLowerCase()}/${item.revision}`;
  const revisionPath = item => `/${encodeURIComponent(item.assetId)}/revisions/${item.revision}`;
  const preferred = typeof locale === 'string' && LOCALE.test(locale) && locale.toLowerCase() !== 'vn' ? locale.toLowerCase() : 'vi';

  function node(tag, text) {
    const element = doc.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function button(text, action) {
    const element = node('button', text);
    element.type = 'button';
    element.className = 'secondary-button compact';
    element.addEventListener('click', action);
    return element;
  }

  function field(parent, label, { tag = 'input', type = 'text', max, value = '' } = {}) {
    const wrapper = node('label', label);
    const input = node(tag);
    if (tag === 'input') input.type = type;
    if (max) input.maxLength = max;
    if (type !== 'file') input.value = value;
    wrapper.append(input);
    parent.append(wrapper);
    return input;
  }

  function details(name) {
    const element = node('details');
    element.append(node('summary', name));
    return element;
  }

  const root = node('section');
  root.className = 'gallery-editor stack-form';
  root.setAttribute('aria-label', 'Bộ ảnh địa điểm');
  const count = node('p');
  count.setAttribute('role', 'status');
  const rows = node('ol');
  const library = details('Chọn từ thư viện ảnh');
  const upload = details('Tải ảnh mới lên');
  const status = node('p');
  status.setAttribute('role', 'status');
  root.append(count, rows, library, upload, status);

  const assets = node('ul');
  const history = node('div');
  const page = node('span');
  const previous = button('Trang trước', () => void loadList(offset - PAGE_SIZE));
  const next = button('Trang sau', () => void loadList(offset + PAGE_SIZE));
  const refresh = button('Tải lại thư viện', () => void loadList(offset));
  library.append(refresh, ' ', previous, ' ', page, ' ', next, assets, history);

  const fields = node('div');
  fields.className = 'form-grid two';
  const file = field(fields, 'Tệp ảnh', { type: 'file' });
  file.accept = IMAGE_TYPES.join(',');
  const label = field(fields, 'Tên ảnh', { max: 160 });
  const license = field(fields, 'Bằng chứng quyền sử dụng', { max: 500 });
  label.placeholder = 'Ví dụ: Mặt tiền cửa hàng OOG';
  license.placeholder = 'Ví dụ: Ảnh do đối tác cung cấp theo email chấp thuận ngày …';
  const alt = field(fields, 'Mô tả ảnh (tiếng Việt)', { max: 200 });
  const licenseHelp = 'Ghi nguồn ảnh và căn cứ được phép đăng để người duyệt đối chiếu. Có thể ghi đơn vị sở hữu ảnh, số văn bản, email chấp thuận hoặc đường dẫn giấy phép.';
  license.setAttribute('aria-description', licenseHelp);
  const help = node('p', licenseHelp);
  help.className = 'gallery-license-help';
  upload.append(fields, help);
  const uploadButton = button('Tải ảnh lên', () => void startUpload());
  const uploaded = node('div');
  const retry = button('Thử lại', () => void writePending());
  upload.append(uploadButton, uploaded);
  root.append(retry);
  container.append(root);

  let offset = 0;
  let total = 0;
  let hasListing = false;
  let busy = false;
  let pending = null;

  function say(text = '') {
    status.textContent = text;
  }

  function preview(item, altText) {
    if (!base || typeof item.assetId !== 'string' || !ID.test(item.assetId) ||
        !Number.isInteger(item.revision) || item.revision <= 0 || item.revision > 2147483647) return node('span');
    const image = node('img');
    image.alt = altText;
    image.width = 96;
    image.height = 64;
    image.loading = 'lazy';
    image.style.objectFit = 'contain';
    image.addEventListener('error', () => { image.hidden = true; }, { once: true });
    image.src = `${base}${revisionPath(item)}/preview`;
    return image;
  }

  function textEditor(row, item) {
    const translations = details('Mô tả và chú thích');
    const fields = node('div');
    fields.className = 'form-grid two';
    const keys = new Map([preferred, ...DEFAULT_LANGUAGES].map(key => [key, key]));
    for (const key of [...Object.keys(item.alt ?? {}), ...Object.keys(item.caption ?? {})]) {
      if (LOCALE.test(key)) keys.set(key.toLowerCase(), keys.get(key.toLowerCase()) ?? key);
    }
    for (const key of keys.values()) {
      const language = languageLabel(key);
      for (const [property, title, tag] of [['alt', 'Mô tả ảnh', 'input'], ['caption', 'Chú thích ảnh', 'textarea']]) {
        const saved = Object.keys(item[property] ?? {}).find(savedKey => savedKey.toLowerCase() === key.toLowerCase());
        const storedKey = saved ?? key;
        const input = field(fields, `${title} – ${language}`,
          { tag, value: item[property]?.[storedKey] ?? '' });
        input.addEventListener('input', () => {
          if (input.value) (item[property] ??= {})[storedKey] = input.value;
          else if (item[property]) {
            delete item[property][storedKey];
            if (!Object.keys(item[property]).length) delete item[property];
          }
        });
      }
    }
    translations.append(fields);
    translations.open = expanded.has(item);
    translations.addEventListener('toggle', () => {
      if (translations.open) expanded.add(item);
      else expanded.delete(item);
    });
    row.append(translations);
  }

  function renderRows(focusIndex, focusSelector) {
    rows.replaceChildren();
    count.textContent = `${values.length} / ${MAX_ITEMS} ảnh`;
    values.forEach((item, index) => {
      const position = index + 1;
      const info = records.get(revisionKey(item));
      const row = node('li');
      const title = node('p', `${info?.label ?? item.assetId} · Phiên bản ${item.revision}${item.cover ? ' · Ảnh bìa' : ''}`);
      row.append(title, preview(item, item.alt?.[preferred] || item.alt?.vi || info?.label || `Ảnh ${position}`));
      const up = button(`Đưa ảnh ${position} lên`, () => move(index, -1));
      const down = button(`Đưa ảnh ${position} xuống`, () => move(index, 1));
      up.disabled = index === 0;
      down.disabled = index === values.length - 1;
      const cover = button(item.cover ? `Bỏ ảnh bìa ở ảnh ${position}` : `Đặt ảnh ${position} làm ảnh bìa`, () => {
        if (item.cover) delete item.cover;
        else {
          for (const value of values) if (value.cover) delete value.cover;
          item.cover = true;
        }
        renderRows(index, '[data-cover]');
      });
      cover.dataset.cover = '';
      const remove = button(`Xóa ảnh ${position}`, () => {
        values.splice(index, 1);
        renderRows(Math.min(index, values.length - 1), '[data-remove]');
        if (!values.length) library.querySelector('summary').focus();
      });
      remove.dataset.remove = '';
      row.append(up, ' ', down, ' ', cover, ' ', remove);
      textEditor(row, item);
      rows.append(row);
    });
    if (focusSelector) rows.children[focusIndex]?.querySelector(focusSelector)?.focus();
    sync();
  }

  function move(index, change) {
    const target = index + change;
    if (target < 0 || target >= values.length) return;
    [values[index], values[target]] = [values[target], values[index]];
    renderRows(target, '[data-cover]');
  }

  function addRevision(record) {
    if (signal.aborted || busy || record.status !== 'ready' || values.length >= MAX_ITEMS ||
        values.some(item => sameRevision(record, item))) return;
    records.set(revisionKey(record), record);
    const item = { assetId: record.assetId, revision: record.revision };
    if (record.altText) item.alt = { vi: record.altText };
    values.push(item);
    renderRows(values.length - 1, '[data-cover]');
    say(`Đã thêm ${record.label}.`);
  }

  function addButton(record) {
    const element = button(`Thêm ${record.label}, phiên bản ${record.revision}`, () => addRevision(record));
    element.dataset.addRevision = revisionKey(record);
    return element;
  }

  function sync() {
    const blocked = busy || Boolean(pending);
    refresh.disabled = blocked;
    previous.disabled = blocked || offset === 0;
    next.disabled = blocked || offset + PAGE_SIZE >= total;
    uploadButton.disabled = blocked || values.length >= MAX_ITEMS;
    for (const input of [file, label, license, alt]) input.disabled = uploadButton.disabled;
    for (const control of root.querySelectorAll('[data-asset-control]')) control.disabled = blocked;
    const selected = new Set(values.map(revisionKey));
    for (const control of root.querySelectorAll('[data-add-revision]')) {
      control.disabled = blocked || values.length >= MAX_ITEMS || selected.has(control.dataset.addRevision);
    }
    retry.hidden = !pending || busy;
    retry.dataset.scopeAssetAction = pending?.scopeAssetAction ?? '';
  }

  async function request(path, body) {
    if (!base) throw Object.assign(new Error('Địa chỉ thư viện ảnh phải cùng nguồn với trang quản trị.'), { status: 400 });
    const response = await view.fetch(`${base}${path}`, {
      credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error', signal,
      ...(body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body })
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      let message = '';
      if (response.status === 401) message = 'Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại.';
      else if (Object.hasOwn(ACCESS_MESSAGES, data?.code)) message = ACCESS_MESSAGES[data.code];
      else if (response.status === 403) message = 'Tài khoản hiện tại không có quyền thực hiện thao tác này.';
      else if (typeof data?.code === 'string' && data.code.startsWith('WP11_') && typeof data.error === 'string') message = data.error;
      throw Object.assign(new Error(message), { status: response.status });
    }
    return response.json();
  }

  async function read(path, waiting, render) {
    if (busy || pending || signal.aborted) return;
    busy = true;
    sync();
    say(waiting);
    try {
      const result = await request(path);
      if (signal.aborted) return;
      render(result);
      say();
    } catch (error) {
      if (!signal.aborted) say(error.status && error.message ? error.message : 'Không thể tải thư viện ảnh. Hãy thử lại.');
    } finally {
      busy = false;
      if (!signal.aborted) sync();
    }
  }

  function loadList(start) {
    return read(`?limit=${PAGE_SIZE}&offset=${start}`, 'Đang tải thư viện ảnh…', result => {
      if (!Array.isArray(result?.assets) || !Number.isInteger(result.total) || result.total < 0) throw new Error();
      assets.replaceChildren();
      history.replaceChildren();
      offset = start;
      total = result.total;
      hasListing = true;
      page.textContent = `Trang ${offset / PAGE_SIZE + 1} / ${Math.max(1, Math.ceil(total / PAGE_SIZE))}`;
      for (const record of result.assets.filter(isLibraryRevision)) {
        const row = node('li');
        const open = button(`Xem phiên bản ${record.label}`, () => void loadHistory(record));
        open.dataset.assetControl = '';
        row.append(open, ` · Phiên bản ${record.revision} · ${STATUS[record.status]}`);
        if (record.status === 'ready') row.append(' ', addButton(record));
        assets.append(row);
      }
      if (!assets.children.length) assets.append(node('li', 'Thư viện chưa có ảnh ở trang này.'));
    });
  }

  function loadHistory(asset) {
    return read(`/${encodeURIComponent(asset.assetId)}`, 'Đang tải các phiên bản…', result => {
      if (!Array.isArray(result?.revisions)) throw new Error();
      const versions = node('ul');
      for (const record of result.revisions.filter(isLibraryRevision)) {
        if (record.assetId.toLowerCase() !== asset.assetId.toLowerCase()) continue;
        const row = node('li', `Phiên bản ${record.revision} · ${STATUS[record.status]} `);
        if (record.status === 'ready') row.append(preview(record, record.altText || record.label), addButton(record));
        versions.append(row);
      }
      history.replaceChildren(node('h4', `Các phiên bản của ${asset.label}`), versions);
    });
  }

  async function writePending() {
    if (!pending || busy || signal.aborted) return;
    const operation = pending;
    busy = true;
    sync();
    say(operation.waiting);
    try {
      const record = await request(operation.path, operation.body);
      if (signal.aborted) return;
      if (!isLibraryRevision(record) || !operation.matches(record)) throw new Error();
      pending = null;
      operation.accept(record);
    } catch (error) {
      if (signal.aborted) return;
      const retryable = !error.status || error.status >= 500 || [408, 429].includes(error.status);
      if (!retryable) pending = null;
      say(error.status && error.message ? error.message : retryable ? 'Chưa xác nhận được kết quả. Hãy thử lại.' : 'Không thể lưu ảnh.');
    } finally {
      busy = false;
      if (!signal.aborted) sync();
    }
  }

  function showUploaded(record) {
    uploaded.replaceChildren();
    const messages = { ready: 'Ảnh đã được duyệt.', quarantined: 'Ảnh mới đang chờ duyệt.', rejected: 'Ảnh đã bị từ chối.' };
    uploaded.append(node('p', messages[record.status]));
    if (record.status === 'rejected') return;
    uploaded.append(preview(record, record.altText || record.label));
    if (record.status === 'ready') {
      uploaded.append(addButton(record));
      return;
    }
    const note = field(uploaded, 'Ghi chú duyệt', { max: 500 });
    const approve = button('Duyệt ảnh', () => {
      if (busy || pending) return;
      if (!note.value.trim()) { say('Hãy nhập ghi chú duyệt.'); note.focus(); return; }
      if (!/^[0-9a-f]{64}$/i.test(record.sha256)) { say('Mã kiểm tra nội dung của ảnh không hợp lệ.'); return; }
      pending = {
        scopeAssetAction: 'approve',
        path: `${revisionPath(record)}/review`, waiting: 'Đang duyệt ảnh…',
        body: JSON.stringify({ decision: 'approve', note: note.value.trim(), expectedSha256: record.sha256, idempotencyKey: requestId(view) }),
        matches: result => sameRevision(result, record) && result.status === 'ready' && result.sha256 === record.sha256,
        accept: result => { showUploaded(result); say('Có thể thêm phiên bản đã duyệt vào bộ ảnh.'); }
      };
      void writePending();
    });
    note.dataset.assetControl = approve.dataset.assetControl = '';
    uploaded.append(approve);
  }

  async function startUpload() {
    if (uploadButton.disabled || signal.aborted) return;
    const chosen = file.files[0];
    if (!chosen || !IMAGE_TYPES.includes(chosen.type) || !chosen.size || chosen.size > MAX_BYTES) {
      say('Hãy chọn ảnh PNG, JPEG hoặc WebP tĩnh, dung lượng tối đa 5 MiB.');
      return;
    }
    if (!label.value.trim()) {
      say('Nhập tên để nhận biết ảnh trong thư viện.');
      label.focus();
      return;
    }
    if (!license.value.trim()) {
      say('Ghi nguồn ảnh và căn cứ được phép đăng ảnh.');
      license.focus();
      return;
    }
    busy = true;
    sync();
    say('Đang đọc tệp ảnh…');
    try {
      const image = await fileDataUrl(view, chosen);
      if (signal.aborted) return;
      const payload = { assetId: null, expectedRevision: 0, kind: 'photo', originalFilename: chosen.name,
        label: label.value.trim(), licenseNote: license.value.trim(), altText: alt.value.trim(), image, idempotencyKey: requestId(view) };
      pending = {
        scopeAssetAction: 'create',
        path: '/upload', waiting: 'Đang tải ảnh lên…', body: JSON.stringify(payload),
        matches: record => record.revision === 1 && record.kind === 'photo',
        accept: record => {
          file.value = label.value = license.value = alt.value = '';
          hasListing = false;
          showUploaded(record);
          say('Đã tải ảnh lên thư viện.');
        }
      };
    } catch {
      if (!signal.aborted) say('Không thể đọc tệp ảnh. Hãy chọn lại tệp.');
    } finally {
      busy = false;
      if (!pending && !signal.aborted) sync();
    }
    await writePending();
  }

  library.addEventListener('toggle', () => {
    if (library.open && !hasListing) void loadList(offset);
  });
  root.addEventListener('keydown', event => {
    if (event.key === 'Enter' && event.target.tagName === 'INPUT' && event.target.type === 'text') event.preventDefault();
  });
  renderRows();

  return {
    getValue: () => values.map(copyItem),
    dispose() {
      lifetime.abort();
      pending = null;
      root.remove();
    }
  };
}
