const API = '/admin/asset-library';
const LIMIT = 50;
const MAX_BYTES = 5 * 1024 * 1024;
const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const KINDS = { photo: 'Ảnh', icon: 'Biểu tượng', thumbnail: 'Ảnh thu nhỏ' };
const STATUSES = { quarantined: 'Chờ duyệt', ready: 'Sẵn sàng', rejected: 'Đã từ chối' };
const STAGING_MESSAGE = 'Thư viện tài nguyên chưa được bật.';
const ACCOUNT_MESSAGE = 'Thư viện yêu cầu tài khoản quản trị cơ sở dữ liệu đã đổi mật khẩu nếu được yêu cầu.';
const FILE_MESSAGE = 'Chọn ảnh PNG, JPEG hoặc WebP tĩnh, dung lượng từ 1 byte đến 5 MiB.';
const CONFLICT_MESSAGES = {
  WP11_REVISION_CONFLICT: 'Tài nguyên đã có phiên bản mới.',
  WP11_REVIEWED: 'Phiên bản này đã được duyệt hoặc từ chối.',
  WP11_REQUEST_CONFLICT: 'Mã yêu cầu đã được dùng cho thao tác khác.',
  WP11_DIGEST_MISMATCH: 'Mã SHA-256 của phiên bản đã thay đổi.',
  WP11_SOURCE_NOT_READY: 'Phiên bản nguồn cần được duyệt trước khi tạo ảnh thu nhỏ.'
};
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const SHA256 = /^[\da-f]{64}$/i;
const CROP_FIELDS = ['left', 'top', 'width', 'height'];

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function isRevision(record) {
  return record && typeof record.assetId === 'string' && UUID.test(record.assetId) &&
    Object.hasOwn(KINDS, record.kind) && Number.isSafeInteger(record.revision) && record.revision > 0 &&
    Object.hasOwn(STATUSES, record.status) && RASTER_TYPES.has(record.mimeType) &&
    ['label', 'originalFilename', 'licenseNote', 'altText', 'sourceSha256', 'sha256', 'createdAt', 'uploadedBy']
      .every(key => typeof record[key] === 'string') && SHA256.test(record.sha256) && SHA256.test(record.sourceSha256) &&
    ['sizeBytes', 'width', 'height'].every(key => Number.isSafeInteger(record[key]) && record[key] > 0) &&
    (record.status === 'quarantined' ? record.review === null :
      record.review?.decision === (record.status === 'ready' ? 'approve' : 'reject') &&
      ['note', 'actor', 'reviewedAt'].every(key => typeof record.review[key] === 'string'));
}

function selectedFileError(file) {
  if (!RASTER_TYPES.has(file.type) || !file.size || file.size > MAX_BYTES) return FILE_MESSAGE;
  if (!file.name.trim() || file.name.length > 200 || /[\\/\u0000-\u001f\u007f]/.test(file.name) ||
      ['.', '..'].includes(file.name.trim())) return 'Tên tệp ảnh không hợp lệ hoặc dài quá 200 ký tự.';
  return '';
}

function readDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function revisionPath(record) {
  return `${API}/${record.assetId}/revisions/${record.revision}`;
}

function sameAsset(left, right) {
  return typeof left === 'string' && typeof right === 'string' && left.toLowerCase() === right.toLowerCase();
}

function accessMessage(error) {
  if (['WP11_DATABASE_ADMIN_REQUIRED', 'PASSWORD_CHANGE_REQUIRED'].includes(error?.code)) return ACCOUNT_MESSAGE;
  if (error?.code === 'SAME_ORIGIN_REQUIRED') return 'Hãy mở thư viện từ cùng địa chỉ với portal quản trị.';
  if (error?.status === 403 || ['STAGING_ONLY', 'WP11_DISABLED'].includes(error?.code)) return STAGING_MESSAGE;
  return '';
}

function mountDerivationForm(detail) {
  detail.insertAdjacentHTML('beforeend', `
    <form id="asset-library-derive-form" class="stack-form" aria-labelledby="asset-library-derive-heading" hidden>
      <h3 id="asset-library-derive-heading">Tạo ảnh thu nhỏ</h3>
      <div class="form-grid two">
        <label>Tên ảnh thu nhỏ<input id="asset-library-derive-label" maxlength="160" required></label>
        <label>Mô tả ảnh (alt, không bắt buộc)<input id="asset-library-derive-alt" maxlength="200"></label>
        <label>Rộng tối đa (1–1024 px)<input id="asset-library-derive-width" type="number" min="1" max="1024" value="256" required></label>
        <label>Cao tối đa (1–1024 px)<input id="asset-library-derive-height" type="number" min="1" max="1024" value="256" required></label>
      </div>
      <fieldset aria-describedby="asset-library-derive-crop-help">
        <legend>Vùng cắt (không bắt buộc)</legend>
        <p id="asset-library-derive-crop-help" class="field-help">Để trống cả bốn ô để dùng toàn bộ ảnh. Tọa độ tính bằng pixel từ góc trên trái của ảnh đã xử lý.</p>
        <div class="form-grid two">
          <label>Trái (px)<input id="asset-library-derive-crop-left" type="number" min="0"></label>
          <label>Trên (px)<input id="asset-library-derive-crop-top" type="number" min="0"></label>
          <label>Rộng (px)<input id="asset-library-derive-crop-width" type="number" min="1"></label>
          <label>Cao (px)<input id="asset-library-derive-crop-height" type="number" min="1"></label>
        </div>
      </fieldset>
      <div class="form-actions">
        <button id="asset-library-derive" type="submit" class="primary-button" disabled>Tạo ảnh thu nhỏ</button>
      </div>
    </form>
  `);
}

export function createAssetLibraryView({ request }) {
  const el = name => document.getElementById(`asset-library-${name}`);
  const panel = document.getElementById('section-assets');
  const form = el('upload-form');
  const previewImage = el('preview');
  mountDerivationForm(el('detail'));
  const deriveForm = el('derive-form');
  const cropControls = CROP_FIELDS.map(key => el(`derive-crop-${key}`));
  let lifetime = null;
  let detailRequest = null;
  let previewRequest = null;
  let listing = null;
  let detail = null;
  let selected = null;
  let selectedId = null;
  let appendTarget = null;
  let previewUrl = null;
  let pending = null;
  let busy = false;
  let loading = false;
  let stale = false;
  let offset = 0;

  function notice(message = '', error = false) {
    el('message').textContent = message;
    el('message').classList.toggle('error', error);
  }

  function locked() {
    return !listing || loading || busy || Boolean(pending) || stale;
  }

  function derivationTransform() {
    const width = el('derive-width');
    const height = el('derive-height');
    if (!width.validity.valid || !height.validity.valid ||
        !Number.isInteger(width.valueAsNumber) || !Number.isInteger(height.valueAsNumber)) return null;
    let crop = null;
    if (cropControls.some(input => input.value || input.validity.badInput)) {
      if (cropControls.some(input => !input.validity.valid || !Number.isInteger(input.valueAsNumber))) return null;
      crop = Object.fromEntries(CROP_FIELDS.map((key, index) => [key, cropControls[index].valueAsNumber]));
      if (crop.left + crop.width > selected.width || crop.top + crop.height > selected.height) return null;
    }
    return { crop, maxWidth: width.valueAsNumber, maxHeight: height.valueAsNumber };
  }

  function sync() {
    const disabled = locked();
    form.dataset.scopeAction = appendTarget ? 'edit' : 'create';
    el('retry').dataset.scopeAction = pending?.scopeAction ?? '';
    const file = el('file').files[0];
    for (const name of ['label', 'license', 'alt', 'file', 'cancel-append', 'append']) el(name).disabled = disabled;
    el('kind').disabled = disabled || Boolean(appendTarget);
    el('upload').disabled = disabled || !file || Boolean(selectedFileError(file)) ||
      !el('label').value.trim() || !el('license').value.trim();
    el('review').hidden = selected?.status !== 'quarantined';
    el('review-note').disabled = disabled;
    el('approve').disabled = el('reject').disabled = disabled || !el('review-note').value.trim();
    deriveForm.hidden = selected?.status !== 'ready';
    for (const input of deriveForm.querySelectorAll('input')) input.disabled = disabled || deriveForm.hidden;
    el('derive').disabled = disabled || deriveForm.hidden || !el('derive-label').value.trim() || !derivationTransform();
    el('refresh').disabled = !lifetime || loading || busy || Boolean(pending);
    el('retry').hidden = !pending || busy;
    el('prev').disabled = disabled || offset === 0;
    el('next').disabled = disabled || offset + LIMIT >= (listing?.total ?? 0);
    for (const button of panel.querySelectorAll('[data-asset-select]')) button.disabled = disabled;
    panel.setAttribute('aria-busy', String(loading || busy));
  }

  function selectionCell(row, label, active, select) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary-button compact';
    button.dataset.assetSelect = '';
    button.textContent = label;
    button.setAttribute('aria-pressed', String(active));
    button.addEventListener('click', select);
    row.insertCell().append(button);
  }

  function renderList() {
    const body = el('list-body');
    body.replaceChildren();
    for (const record of listing?.assets ?? []) {
      const row = body.insertRow();
      selectionCell(row, record.label, sameAsset(record.assetId, selectedId), () => void loadDetail(record.assetId));
      for (const value of [KINDS[record.kind], record.revision, STATUSES[record.status]]) row.insertCell().textContent = value;
    }
    el('empty').hidden = !listing || listing.assets.length > 0;
    el('pagination').hidden = !listing || (offset === 0 && listing.total <= LIMIT);
    el('page').textContent = listing
      ? `Trang ${offset / LIMIT + 1} / ${Math.max(1, Math.ceil(listing.total / LIMIT))} · ${listing.total} tài nguyên` : '';
  }

  function clearPreview() {
    previewRequest?.abort();
    previewRequest = null;
    previewImage.hidden = true;
    previewImage.removeAttribute('src');
    previewImage.alt = '';
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    el('preview-status').textContent = '';
  }

  function clearDetail() {
    detailRequest?.abort();
    detailRequest = null;
    clearPreview();
    selected = detail = null;
    el('detail').hidden = true;
    el('history-body').replaceChildren();
    el('revision-metadata').replaceChildren();
    for (const name of ['history-title', 'revision-title', 'digest']) el(name).textContent = '';
    el('review-note').value = '';
    deriveForm.reset();
  }

  function setUploadTarget(record = null) {
    appendTarget = record;
    form.reset();
    el('upload-heading').textContent = record ? 'Tải lên phiên bản mới' : 'Tải lên tài nguyên mới';
    el('upload-target').hidden = !record;
    el('upload-target').textContent = record ? `${record.label} · Sau phiên bản ${record.revision}` : '';
    el('cancel-append').hidden = !record;
    if (record) {
      el('kind').value = record.kind;
      el('label').value = record.label;
      el('license').value = record.licenseNote;
      el('alt').value = record.altText;
    }
    sync();
  }

  function blockLibrary(message) {
    clearDetail();
    listing = null;
    selectedId = null;
    renderList();
    setUploadTarget();
    notice(message, true);
  }

  async function loadPreview(record) {
    clearPreview();
    const status = el('preview-status');
    if (record.status === 'rejected') {
      status.textContent = 'Phiên bản bị từ chối. Ảnh xem trước đã bị khóa.';
      return;
    }
    previewRequest = new AbortController();
    const { signal } = previewRequest;
    status.textContent = 'Đang tải ảnh xem trước…';
    try {
      const blob = await request(`${revisionPath(record)}/preview`, { signal, cache: 'no-store', redirect: 'error' }, 'blob');
      if (signal.aborted) return;
      if (blob.type !== record.mimeType || blob.size !== record.sizeBytes || blob.size > MAX_BYTES) {
        throw new Error('Unexpected preview content');
      }
      previewUrl = URL.createObjectURL(blob);
      previewImage.alt = record.altText;
      previewImage.src = previewUrl;
      previewImage.hidden = false;
      status.textContent = '';
    } catch (error) {
      if (signal.aborted) return;
      const access = accessMessage(error);
      if (access) return blockLibrary(access);
      status.textContent = 'Không thể tải ảnh xem trước. Tải lại để cập nhật trạng thái phiên bản.';
    }
  }

  function showRevision(record) {
    selected = record;
    const body = el('history-body');
    body.replaceChildren();
    for (const item of detail.revisions) {
      const row = body.insertRow();
      selectionCell(row, String(item.revision), item === record, () => showRevision(item));
      for (const value of [item.label, STATUSES[item.status], item.createdAt]) row.insertCell().textContent = value;
    }
    el('revision-title').textContent = `Phiên bản ${record.revision} · ${record.label}`;
    const metadata = [
      ['Tệp gốc', record.originalFilename], ['Quyền sử dụng', record.licenseNote],
      ['Mô tả ảnh (alt)', record.altText || '—'], ['SHA-256 của tệp gốc', record.sourceSha256],
      ['Ảnh đã xử lý', `${record.mimeType} · ${record.width} × ${record.height} px · ${record.sizeBytes} byte`],
      ['Người tải lên', record.uploadedBy]
    ];
    if (record.review) metadata.push(
      ['Quyết định', STATUSES[record.status]], ['Ghi chú duyệt', record.review.note],
      ['Người duyệt', record.review.actor], ['Thời điểm duyệt (UTC)', record.review.reviewedAt]
    );
    const list = el('revision-metadata');
    list.replaceChildren();
    for (const [label, value] of metadata) {
      const entry = document.createElement('div');
      const term = document.createElement('dt');
      const description = document.createElement('dd');
      term.textContent = label;
      description.textContent = value;
      entry.append(term, description);
      list.append(entry);
    }
    el('digest').textContent = record.sha256;
    el('review-note').value = '';
    deriveForm.reset();
    el('derive-label').value = `${record.label.slice(0, 146)} · Ảnh thu nhỏ`;
    el('derive-alt').value = record.altText;
    el('detail').hidden = false;
    sync();
    void loadPreview(record);
  }

  async function loadDetail(id, number) {
    if (locked()) return;
    if (appendTarget && !sameAsset(appendTarget.assetId, id)) setUploadTarget();
    clearDetail();
    selectedId = id;
    renderList();
    sync();
    detailRequest = new AbortController();
    const { signal } = detailRequest;
    try {
      const result = await request(`${API}/${id}`, { signal, cache: 'no-store', redirect: 'error' });
      if (signal.aborted) return;
      if (result?.publicRuntimeAllowed !== false || !sameAsset(result.assetId, id) || !Array.isArray(result.revisions) ||
          !result.revisions.length || !result.revisions.every((item, index, all) =>
            isRevision(item) && sameAsset(item.assetId, id) && item.kind === result.kind &&
            (index ? item.revision < all[index - 1].revision : item.revision === result.latestRevision))) {
        return blockLibrary(STAGING_MESSAGE);
      }
      detail = result;
      el('history-title').textContent = `Lịch sử phiên bản · ${result.revisions[0].label}`;
      showRevision(result.revisions.find(item => item.revision === number) ?? result.revisions[0]);
    } catch (error) {
      if (signal.aborted) return;
      const access = accessMessage(error);
      if (access) return blockLibrary(access);
      notice('Không thể tải lịch sử phiên bản. Hãy thử lại.', true);
    }
  }

  async function loadList(nextOffset, id = null, number, message = '') {
    if (!lifetime || loading || busy || pending) return;
    const { signal } = lifetime;
    loading = true;
    stale = false;
    listing = null;
    selectedId = id;
    offset = nextOffset;
    clearDetail();
    renderList();
    setUploadTarget();
    notice('Đang tải thư viện tài nguyên…');
    try {
      const result = await request(`${API}?limit=${LIMIT}&offset=${offset}`, { signal, cache: 'no-store', redirect: 'error' });
      if (signal.aborted) return;
      if (result?.mode !== 'staging-asset-library' || result.publicRuntimeAllowed !== false ||
          result.limit !== LIMIT || result.offset !== offset || !Number.isSafeInteger(result.total) || result.total < 0 ||
          !Array.isArray(result.assets) || !result.assets.every(isRevision)) {
        return blockLibrary(STAGING_MESSAGE);
      }
      listing = result;
      renderList();
      notice(message);
    } catch (error) {
      if (!signal.aborted) notice(accessMessage(error) || error.message || 'Không thể tải thư viện. Hãy tải lại.', true);
    } finally {
      if (!signal.aborted) {
        loading = false;
        sync();
      }
    }
    if (!signal.aborted && listing && id) await loadDetail(id, number);
  }

  async function sendPending() {
    if (!pending || busy || !lifetime) return;
    const { signal } = lifetime;
    const { path, body, matches, verify, message, hidesPreview } = pending;
    busy = true;
    notice('Đang gửi yêu cầu…');
    sync();
    let result;
    try {
      result = await request(path, { method: 'POST', body, signal, redirect: 'error' });
      if (signal.aborted) return;
      if (!isRevision(result) || !matches(result)) throw new Error('Unexpected revision');
      if (verify) {
        try {
          await verify(result, signal);
        } catch (error) {
          if (accessMessage(error)) throw error;
          // A failed readback cannot establish whether the write committed.
          throw new Error('Derivative readback failed', { cause: error });
        }
      }
      if (signal.aborted) return;
      pending = null;
    } catch (error) {
      if (signal.aborted) return;
      result = null;
      const access = accessMessage(error);
      if (access) {
        pending = null;
        blockLibrary(access);
      } else if (error?.status === 409 && Object.hasOwn(CONFLICT_MESSAGES, error.code)) {
        pending = null;
        stale = true;
        clearDetail();
        notice(`${CONFLICT_MESSAGES[error.code]} Tải lại trước khi thử lại.`, true);
      } else if (error?.status >= 400 && error.status < 500 && ![408, 429].includes(error.status) &&
          !(verify && error.code === 'RELEASE_BUSY')) {
        pending = null;
        notice(error.code === 'WP11_INVALID_IMAGE'
          ? 'Ảnh không hợp lệ. Dùng ảnh PNG, JPEG hoặc WebP tĩnh, tối đa 5 MiB và 4096 px mỗi cạnh.'
          : error.message || 'Yêu cầu không hợp lệ.', true);
        if (hidesPreview && selected) void loadPreview(selected);
      } else {
        notice('Chưa rõ kết quả. Thử lại để gửi đúng yêu cầu đã lưu.', true);
      }
    } finally {
      if (!signal.aborted) {
        busy = false;
        sync();
      }
    }
    if (result && !signal.aborted) await loadList(offset, result.assetId, result.revision, message);
  }

  async function upload(event) {
    event.preventDefault();
    if (locked() || !lifetime || el('upload').disabled) return;
    const { signal } = lifetime;
    const file = el('file').files[0];
    const payload = {
      assetId: appendTarget?.assetId ?? null, expectedRevision: appendTarget?.revision ?? 0,
      kind: el('kind').value, label: el('label').value.trim(), originalFilename: file.name,
      licenseNote: el('license').value.trim(), altText: el('alt').value.trim()
    };
    busy = true;
    sync();
    try {
      const image = await readDataUrl(file);
      if (signal.aborted) return;
      pending = {
        scopeAction: payload.assetId ? 'edit' : 'create',
        path: `${API}/upload`, body: JSON.stringify({ ...payload, image, idempotencyKey: uuid() }),
        matches: result => result.revision === payload.expectedRevision + 1 && result.kind === payload.kind &&
          (!payload.assetId || sameAsset(result.assetId, payload.assetId)),
        message: 'Đã tải lên phiên bản tài nguyên.'
      };
    } catch {
      if (!signal.aborted) notice('Không thể đọc tệp ảnh. Hãy chọn lại tệp.', true);
    } finally {
      if (!signal.aborted) {
        busy = false;
        sync();
      }
    }
    if (!signal.aborted) await sendPending();
  }

  function review(decision) {
    const note = el('review-note').value.trim();
    if (locked() || selected?.status !== 'quarantined' || !note) return;
    const record = selected;
    const hidesPreview = decision === 'reject';
    if (hidesPreview) clearPreview();
    pending = {
      scopeAction: 'approve',
      path: `${revisionPath(record)}/review`,
      body: JSON.stringify({ decision, note, expectedSha256: record.sha256, idempotencyKey: uuid() }),
      matches: result => sameAsset(result.assetId, record.assetId) && result.revision === record.revision &&
        result.sha256 === record.sha256 && result.review?.decision === decision,
      hidesPreview,
      message: decision === 'approve' ? 'Đã duyệt phiên bản.' : 'Đã từ chối phiên bản.'
    };
    void sendPending();
  }

  function derive(event) {
    event.preventDefault();
    if (locked() || !lifetime || selected?.status !== 'ready' || el('derive').disabled) return;
    const record = selected;
    const transform = derivationTransform();
    const { crop, maxWidth, maxHeight } = transform;
    const label = el('derive-label').value.trim();
    const altText = el('derive-alt').value.trim();
    pending = {
      scopeAction: 'edit',
      path: `${revisionPath(record)}/derive-thumbnail`,
      body: JSON.stringify({ expectedSha256: record.sha256, ...transform, label, altText, idempotencyKey: uuid() }),
      matches: result => !sameAsset(result.assetId, record.assetId) && result.kind === 'thumbnail' &&
        result.revision === 1 && result.mimeType === 'image/png' && result.sourceSha256 === record.sha256 &&
        result.label === label && result.altText === altText && result.licenseNote === record.licenseNote &&
        result.width <= Math.min(maxWidth, crop?.width ?? record.width) &&
        result.height <= Math.min(maxHeight, crop?.height ?? record.height),
      async verify(result, signal) {
        const lineage = await request(`${revisionPath(result)}/lineage`, { signal, cache: 'no-store', redirect: 'error' });
        const readTransform = lineage?.transform;
        if (!sameAsset(lineage?.assetId, result.assetId) || lineage.revision !== result.revision ||
            !sameAsset(lineage.parentAssetId, record.assetId) || lineage.parentRevision !== record.revision ||
            lineage.parentSha256 !== record.sha256 || readTransform?.maxWidth !== maxWidth ||
            readTransform?.maxHeight !== maxHeight || (crop
              ? CROP_FIELDS.some(key => readTransform?.crop?.[key] !== crop[key])
              : readTransform?.crop !== null)) {
          throw new Error('Unexpected derivative lineage');
        }
      },
      message: 'Đã tạo ảnh thu nhỏ.'
    };
    void sendPending();
  }

  function invalidate() {
    lifetime?.abort();
    lifetime = null;
    listing = pending = selectedId = null;
    busy = loading = stale = false;
    offset = 0;
    clearDetail();
    renderList();
    setUploadTarget();
    notice();
  }

  form.addEventListener('submit', upload);
  deriveForm.addEventListener('input', sync);
  deriveForm.addEventListener('submit', derive);
  for (const name of ['label', 'license', 'review-note']) el(name).addEventListener('input', sync);
  el('file').addEventListener('change', () => {
    const file = el('file').files[0];
    const error = file ? selectedFileError(file) : '';
    notice(error, Boolean(error));
    sync();
  });
  el('append').addEventListener('click', () => {
    if (locked() || !detail) return;
    setUploadTarget(detail.revisions[0]);
    el('file').focus();
  });
  el('cancel-append').addEventListener('click', () => setUploadTarget());
  el('approve').addEventListener('click', () => review('approve'));
  el('reject').addEventListener('click', () => review('reject'));
  el('refresh').addEventListener('click', () => void loadList(offset, selectedId));
  el('prev').addEventListener('click', () => void loadList(offset - LIMIT));
  el('next').addEventListener('click', () => void loadList(offset + LIMIT));
  el('retry').addEventListener('click', () => void sendPending());

  return {
    open({ allowed }) {
      if (!allowed) {
        invalidate();
        notice(ACCOUNT_MESSAGE, true);
      } else if (!lifetime) {
        lifetime = new AbortController();
        return loadList(0);
      }
    },
    invalidate,
    isApplying: () => busy || Boolean(pending)
  };
}
