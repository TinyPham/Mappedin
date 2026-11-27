const API = '/admin/floor-planning';
const SOURCE = 'legacy-import:v1';
const kinds = { standard: 'Thông thường', mezzanine: 'Tầng lửng', basement: 'Tầng hầm' };
const roles = { arrival: 'Đến', departure: 'Đi', transfer: 'Nối chuyến', concourse: 'Sảnh', service: 'Dịch vụ', other: 'Khác' };
const bindings = { bound: 'Đã liên kết', missing: 'Thiếu', ambiguous: 'Mơ hồ' };
const cameraFields = ['latitude', 'longitude', 'zoom', 'heading', 'pitch'];
const messages = {
  FLOOR_PLAN_NO_CHANGES: 'Hồ sơ chưa có thay đổi.',
  DUPLICATE_BUILDING_CODE: 'Mã tòa nhà đã được sử dụng.',
  DUPLICATE_FLOOR_CODE: 'Mã tầng đã được sử dụng trong tòa nhà này.',
  BUILDING_HAS_ACTIVE_FLOORS: 'Hãy lưu trữ các tầng quy hoạch trước khi lưu trữ tòa nhà.',
  FLOOR_PLANNING_LIMIT_EXCEEDED: 'Đã đạt giới hạn số hồ sơ quy hoạch.'
};

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function stagingOnly(value, mode) {
  return value?.mode === mode && Number.isSafeInteger(value.revision) && value.revision >= 0 &&
    value.geometryAllowed === false && value.navigationAllowed === false && value.publicRuntimeAllowed === false;
}

function isSnapshot(value) {
  return stagingOnly(value, 'staging-floor-planning') && value.sourceKey === SOURCE &&
    ['buildings', 'floors', 'legacyFloors'].every(key => Array.isArray(value[key]) &&
      value[key].every(item => item && typeof item === 'object' && !Array.isArray(item)));
}

function sameRecord(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && sameRecord(left[key], right[key]));
}

function appendRow(body, values) {
  const row = body.insertRow();
  for (const value of values) row.insertCell().textContent = value ?? '—';
  return row;
}

export function createFloorPlanningView({ request }) {
  const el = name => document.getElementById(`floor-planning-${name}`);
  const panel = document.getElementById('section-floors');
  const form = el('form');
  const editor = el('editor');
  const actionButtons = ['new-building', 'new-floor', 'preview', 'cancel', 'apply', 'retry'];
  const dataInputs = [...form.querySelectorAll('input, select')];
  let epoch = 0;
  let active = false;
  let writable = false;
  let snapshot = null;
  let draft = null;
  let reviewed = null;
  let attempt = null;
  let busy = false;
  let blocked = false;

  function notice(message = '', error = false) {
    const content = document.createElement('span');
    content.textContent = message;
    el('message').replaceChildren(content);
    el('message').classList.toggle('error', error);
  }

  function buildingName(id) {
    const building = snapshot?.buildings.find(item => item.buildingId === id);
    return building ? `${building.code} · ${building.nameVi}` : id;
  }

  function sync() {
    const locked = !snapshot || !writable || busy || blocked || Boolean(attempt);
    const floorFields = !el('floor-fields').hidden;
    const cameraFieldsVisible = floorFields && el('camera-enabled').checked;
    el('camera-fields').hidden = !cameraFieldsVisible;
    for (const input of dataInputs) {
      input.disabled = locked || input.closest('[hidden]') !== null ||
        (input === el('building-id') && draft?.kind === 'update-floor');
    }
    for (const name of actionButtons) el(name).disabled = locked;
    el('new-floor').disabled = locked || !snapshot?.buildings.some(item => !item.archived);
    el('cancel').disabled = busy || Boolean(attempt);
    el('refresh').disabled = busy || Boolean(attempt);
    el('retry').hidden = !attempt || busy;
    el('retry').disabled = busy || !attempt;
    el('apply').hidden = !reviewed || blocked || Boolean(attempt);
    el('review').hidden = !reviewed;
    panel.setAttribute('aria-busy', String(busy));
    for (const button of panel.querySelectorAll('[data-floor-mutation]')) button.disabled = locked;
  }

  function forgetDraft() {
    draft = null;
    reviewed = null;
    editor.hidden = true;
    el('review-body').replaceChildren();
  }

  function openDraft(kind, record = null) {
    if (!snapshot || !writable || busy || blocked || attempt) return;
    const isFloor = kind.endsWith('-floor');
    const archive = kind.startsWith('archive-');
    const verb = archive ? 'Lưu trữ' : record ? 'Sửa' : 'Thêm';
    const id = record ? record[isFloor ? 'floorId' : 'buildingId'] : uuid();
    draft = { kind, id, record };
    reviewed = null;
    editor.hidden = false;
    el('editor-title').textContent = `${verb} ${isFloor ? 'tầng' : 'tòa nhà'} quy hoạch`;
    el('edit-target').hidden = !record;
    el('edit-target').textContent = record ? `${record.code} · ${record.nameVi} · ${id}` : '';
    el('metadata').hidden = archive;
    el('floor-fields').hidden = archive || !isFloor;
    form.reset();
    el('code').value = record?.code ?? '';
    el('name-vi').value = record?.nameVi ?? '';
    el('name-en').value = record?.nameEn ?? '';
    const select = el('building-id');
    select.replaceChildren(new Option('Chọn tòa nhà', ''), ...snapshot.buildings.filter(item => !item.archived)
      .map(item => new Option(`${item.code} · ${item.nameVi}`, item.buildingId)));
    select.value = record?.buildingId ?? '';
    el('kind').value = record?.kind ?? 'standard';
    el('role').value = record?.role ?? 'other';
    el('sort-order').value = record?.sortOrder ?? '0';
    el('elevation-meters').value = record?.elevationMeters ?? '';
    el('visible-in-preview').checked = record?.visibleInPreview ?? false;
    el('camera-enabled').checked = Boolean(record?.camera);
    for (const key of cameraFields) el(key).value = record?.camera?.[key] ?? '';
    notice();
    sync();
    el(archive ? 'preview' : 'code').focus();
  }

  function recordActions(row, record, entity) {
    const cell = row.insertCell();
    if (record.archived || !writable) {
      cell.textContent = '—';
      return;
    }
    for (const [operation, label] of [['update', 'Sửa'], ['archive', 'Lưu trữ']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary-button compact';
      button.dataset.floorMutation = '';
      button.textContent = label;
      button.addEventListener('click', () => openDraft(`${operation}-${entity}`, record));
      cell.append(button, ' ');
    }
  }

  function render() {
    const status = record => record.archived ? 'Đã lưu trữ' : 'Đang quy hoạch';
    const bodies = {};
    for (const name of ['legacy', 'buildings', 'floors']) {
      bodies[name] = el(`${name}-body`);
      bodies[name].replaceChildren();
    }
    for (const record of snapshot?.legacyFloors ?? []) {
      appendRow(bodies.legacy, [record.legacyFloorKey, record.floorId, record.lifecycle, record.bindingSourceFloorKey,
        bindings[record.bindingState], record.translationCount, record.placeCount, record.modelCount, record.kioskCount, record.assetCount]);
    }
    for (const record of snapshot?.buildings ?? []) {
      const row = appendRow(bodies.buildings, [record.code, record.nameVi, record.nameEn, status(record)]);
      recordActions(row, record, 'building');
    }
    for (const record of snapshot?.floors ?? []) {
      const row = appendRow(bodies.floors, [buildingName(record.buildingId), record.code, record.nameVi, record.nameEn,
        kinds[record.kind], roles[record.role], record.sortOrder, record.elevationMeters,
        record.visibleInPreview ? 'Có' : 'Không', status(record)]);
      recordActions(row, record, 'floor');
    }
    for (const name of Object.keys(bodies)) el(`${name}-empty`).hidden = !snapshot || bodies[name].rows.length > 0;
    el('revision').textContent = snapshot ? `Phiên bản quy hoạch ${snapshot.revision}` : '';
  }

  async function fetchSnapshot() {
    const value = await request(`${API}?sourceKey=${encodeURIComponent(SOURCE)}`);
    if (!isSnapshot(value)) throw new Error('Invalid floor planning snapshot');
    return value;
  }

  async function refresh() {
    if (!active || busy || attempt) return;
    const current = epoch;
    busy = true;
    forgetDraft();
    notice('Đang tải quy hoạch tòa nhà và tầng…');
    sync();
    try {
      const value = await fetchSnapshot();
      if (epoch !== current) return;
      snapshot = value;
      blocked = false;
      notice(writable ? '' : 'Phiên hiện tại chỉ có quyền đọc quy hoạch.');
    } catch (error) {
      if (epoch !== current) return;
      blocked = true;
      notice(error.code === 'WP09_DISABLED' ? 'Quy hoạch tòa nhà và tầng chưa được bật.' :
        'Không tải được quy hoạch. Hãy tải lại để thử tiếp.', true);
    } finally {
      if (epoch === current) {
        busy = false;
        render();
        sync();
      }
    }
  }

  function collectChange() {
    const { kind, id } = draft;
    if (kind.startsWith('archive-')) return { kind, id };
    const data = { code: el('code').value, nameVi: el('name-vi').value, nameEn: el('name-en').value || null };
    if (kind.endsWith('-floor')) {
      Object.assign(data, {
        buildingId: draft.record?.buildingId ?? el('building-id').value,
        kind: el('kind').value,
        role: el('role').value,
        sortOrder: el('sort-order').valueAsNumber,
        elevationMeters: el('elevation-meters').value ? el('elevation-meters').valueAsNumber : null,
        visibleInPreview: el('visible-in-preview').checked,
        camera: el('camera-enabled').checked ? Object.fromEntries(cameraFields.map(key => [key, el(key).valueAsNumber])) : null
      });
    }
    return { kind, id, data };
  }

  const post = (step, body) => request(`${API}/${step}`, { method: 'POST', body: JSON.stringify(body) });

  function validatePreview(value, submitted) {
    const { change, expectedRevision } = submitted;
    const { data, ...identity } = change;
    const canonical = data ? { ...identity, data: { ...data, code: data.code.toUpperCase() } } : identity;
    const idKey = change.kind.endsWith('-floor') ? 'floorId' : 'buildingId';
    const expectedAfter = data ? { [idKey]: change.id, ...canonical.data, archived: false } :
      { ...draft.record, archived: true, ...(idKey === 'floorId' ? { visibleInPreview: false } : {}) };
    return stagingOnly(value, 'staging-floor-planning-preview') && value.revision === expectedRevision &&
      typeof value.previewSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.previewSha256) &&
      sameRecord(value.change, canonical) && sameRecord(value.before, draft.record) && sameRecord(value.after, expectedAfter);
  }

  function renderReview({ before, after }) {
    const body = el('review-body');
    const yesNo = value => value == null ? null : value ? 'Có' : 'Không';
    body.replaceChildren();
    for (const [key, label, format = value => value] of [
      ['buildingId', 'ID tòa nhà'], ['floorId', 'ID tầng'], ['code', 'Mã'], ['nameVi', 'Tên tiếng Việt'], ['nameEn', 'Tên tiếng Anh'],
      ['kind', 'Loại tầng', value => kinds[value]], ['role', 'Vai trò', value => roles[value]],
      ['sortOrder', 'Thứ tự'], ['elevationMeters', 'Cao độ (m)'], ['visibleInPreview', 'Hiện khi xem trước', yesNo],
      ['camera', 'Camera (vĩ độ, kinh độ, zoom, hướng, nghiêng)', value => value && cameraFields.map(key => value[key]).join(', ')],
      ['archived', 'Đã lưu trữ', yesNo]
    ]) {
      if (Object.hasOwn(after, key)) appendRow(body, [label, format(before?.[key]), format(after[key])]);
    }
  }

  async function preview(event) {
    event.preventDefault();
    if (!snapshot || !draft || !writable || busy || blocked || attempt) return;
    const change = collectChange();
    if ((change.data && (!change.data.nameVi.trim() || (change.data.nameEn !== null && !change.data.nameEn.trim()))) ||
        change.data?.camera?.heading >= 360) {
      notice('Nhập tên hợp lệ và dùng góc hướng nhỏ hơn 360° khi thiết lập camera.', true);
      return;
    }
    const current = epoch;
    const submitted = { expectedRevision: snapshot.revision, change };
    reviewed = null;
    busy = true;
    notice('Đang kiểm tra đề xuất…');
    sync();
    try {
      const value = await post('preview', submitted);
      if (epoch !== current) return;
      if (!validatePreview(value, submitted)) throw new Error('Invalid floor planning preview');
      reviewed = value;
      renderReview(value);
      notice('Kiểm tra nội dung xem trước rồi xác nhận áp dụng.');
    } catch (error) {
      if (epoch !== current) return;
      if (error.status === 403) {
        writable = false;
        notice('Phiên hiện tại không có quyền chỉnh sửa quy hoạch.', true);
      } else if (error.code === 'FLOOR_PLAN_CONFLICT' || error.code === 'REVISION_CONFLICT') {
        blocked = true;
        notice('Quy hoạch đã thay đổi. Tải lại để xem phiên bản mới.', true);
      } else {
        notice(messages[error.code] || 'Không thể tạo bản xem trước. Kiểm tra lại thông tin và thử tiếp.', true);
      }
    } finally {
      if (epoch === current) {
        busy = false;
        sync();
      }
    }
  }

  async function apply() {
    if (!reviewed || !writable || busy || blocked) return;
    attempt ??= { expectedRevision: reviewed.revision, change: reviewed.change,
      previewSha256: reviewed.previewSha256, idempotencyKey: uuid() };
    const current = epoch;
    busy = true;
    notice('Đang áp dụng thay đổi…');
    sync();
    try {
      const acknowledgment = await post('apply', attempt);
      if (epoch !== current) return;
      const list = attempt.change.kind.endsWith('-floor') ? 'floors' : 'buildings';
      if (!isSnapshot(acknowledgment) || acknowledgment.revision !== attempt.expectedRevision + 1 ||
          !acknowledgment[list].some(item => sameRecord(item, reviewed.after))) throw new Error('Invalid acknowledgment');
      attempt = null;
      blocked = true;
      const value = await fetchSnapshot();
      if (epoch !== current) return;
      if (value.revision < acknowledgment.revision || (value.revision === acknowledgment.revision &&
          !value[list].some(item => sameRecord(item, reviewed.after)))) throw new Error('Invalid readback');
      snapshot = value;
      blocked = false;
      forgetDraft();
      render();
      notice('Đã áp dụng và đọc lại quy hoạch.');
    } catch (error) {
      if (epoch !== current) return;
      if (!attempt) {
        reviewed = null;
        notice('Đã nhận xác nhận lưu nhưng chưa đọc lại được. Tải lại trước khi chỉnh sửa tiếp.', true);
      } else if (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
        attempt = null;
        reviewed = null;
        blocked = error.status === 409;
        if (error.status === 403) writable = false;
        notice(blocked ? 'Thay đổi chưa được áp dụng. Tải lại quy hoạch và xem trước một lần nữa.' :
          'Yêu cầu chỉnh sửa quy hoạch bị từ chối.', true);
      } else {
        notice('Chưa rõ kết quả áp dụng. Thử lại thao tác để gửi lại cùng yêu cầu.', true);
      }
    } finally {
      if (epoch === current) {
        busy = false;
        sync();
      }
    }
  }

  function invalidate() {
    epoch++;
    active = false;
    writable = false;
    snapshot = null;
    busy = false;
    blocked = false;
    attempt = null;
    forgetDraft();
    render();
    notice();
    sync();
  }

  el('refresh').addEventListener('click', refresh);
  el('new-building').addEventListener('click', () => openDraft('create-building'));
  el('new-floor').addEventListener('click', () => openDraft('create-floor'));
  el('cancel').addEventListener('click', () => {
    forgetDraft();
    if (!blocked) notice();
    sync();
  });
  el('apply').addEventListener('click', apply);
  el('retry').addEventListener('click', apply);
  form.addEventListener('submit', preview);
  form.addEventListener('input', () => {
    reviewed = null;
    notice();
    sync();
  });

  return {
    open({ canWrite }) {
      if (active && writable === canWrite) return;
      invalidate();
      active = true;
      writable = canWrite;
      return refresh();
    },
    invalidate,
    isApplying: () => Boolean(attempt) || (busy && Boolean(reviewed))
  };
}
