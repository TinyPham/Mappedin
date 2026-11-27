const SOURCE_KEY = 'legacy-import:v1';
const OPERATIONS = new Map([['split', 'Tách'], ['merge', 'Gộp'], ['move', 'Di chuyển']]);
const LEGACY_STATUS = new Map([
  ['missing', 'Không tìm thấy liên kết trong bản chụp.'],
  ['unique', 'Tìm thấy một kết quả trong bản chụp.'],
  ['ambiguous', 'Nhiều kết quả trùng Mappedin ID trong bản chụp.']
]);
const BLOCKER_COPY = new Map([
  ['LEGACY_UNKNOWN_IDENTITY', 'Cần phê duyệt phân loại địa điểm vật lý hoặc dịch vụ.'],
  ['UNVERIFIED_PLACE_IDENTITY', 'Cần xác minh loại định danh và liên kết hiện tại trong nguồn này.'],
  ['PLACE_LIFECYCLE_UNAVAILABLE', 'Địa điểm phải ở trạng thái đã phát hành hoặc bản nháp.'],
  ['MOVE_IDENTITY_KIND_REQUIRED', 'Để di chuyển, nguồn phải là địa điểm dịch vụ và đích phải là địa điểm vật lý.'],
  ['CURRENT_OCCUPANCY_REQUIRED', 'Chưa ghi nhận vị trí hiện tại của dịch vụ trong nguồn này.'],
  ['UNVERIFIED_CURRENT_OCCUPANCY', 'Cần xác minh địa điểm vật lý hiện tại của dịch vụ trong nguồn này.'],
  ['TARGET_ALREADY_OCCUPIED_BY_SERVICE', 'Dịch vụ đã ở địa điểm đích trong nguồn này.'],
  ['MULTIPLE_CURRENT_OCCUPANCIES', 'Rà soát mọi vị trí hiện tại và xác định liên kết nào cần kết thúc khi di chuyển.'],
  ['SAME_IDENTITY_KIND_REQUIRED', 'Các địa điểm được chọn phải có cùng loại định danh đã xác minh để tách hoặc gộp.'],
  ['CANDIDATE_REQUIRED', 'Cần phê duyệt riêng các địa điểm kế nhiệm và bổ sung dữ liệu hình học nếu cần.'],
  ['ANCHORS_REQUIRED', 'Xác minh các điểm neo dẫn đường và dữ liệu hình học cần thiết.'],
  ['REFERENCE_REVIEW_REQUIRED', 'Rà soát nội dung, danh mục, dẫn đường chuyến bay và kiosk cùng các hạn chế vật lý của từng địa điểm.'],
  ['APPLY_NOT_IMPLEMENTED', 'Bản xem trước chỉ hỗ trợ rà soát nội bộ.']
]);
const INVALID_RESPONSE = 'Phản hồi không khớp với bản phát hành hoặc dữ liệu đã nhập.';
const PLACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_PLACE_IDS_PER_SIDE = 5;
const MAX_HISTORY_REVISION = 100;
const CONTENT_FIELDS = new Map([
  ...[['VN', 'Tiếng Việt'], ['EN', 'Tiếng Anh'], ['ZH', 'Tiếng Trung'], ['JA', 'Tiếng Nhật'], ['KO', 'Tiếng Hàn']]
    .flatMap(([code, label]) => [
      [code, `Tên — ${label}`],
      [`Information${code === 'VN' ? 'VI' : code}`, `Mô tả — ${label}`],
      [`LocationDetail_${code}`, `Vị trí — ${label}`]
    ]),
  ['Phone', 'Điện thoại'], ['OpeningHours', 'Giờ mở cửa']
]);
const ACTIONS = new Map([
  ['keep', 'Giữ nguyên'], ['copy', 'Sao chép'], ['move', 'Di chuyển'], ['clear', 'Xóa nội dung'], ['template', 'Dùng mẫu']
]);
const ACTIONS_WITH_SOURCE = new Set(['copy', 'move']);
const CUSTOM_VALUE_TYPES = new Map([
  ['text', value => typeof value === 'string' && value.length <= 20000],
  ['number', Number.isFinite],
  ['date', value => typeof value === 'string' && /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value],
  ['enum', value => isText(value) && value.length <= 100],
  ['link', value => {
    if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\\]/.test(value)) return false;
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password && !!url.hostname;
    } catch {
      return false;
    }
  }],
  ['media', value => isRecord(value) && Object.keys(value).length === 2 &&
    typeof value.assetId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.assetId) &&
    typeof value.alt === 'string' && value.alt.length <= 500],
  ['localizedText', value => isRecord(value) && Object.entries(value).every(([locale, text]) =>
    locale.length <= 35 && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(locale) &&
    (text === null || CUSTOM_VALUE_TYPES.get('text')(text)))]
]);

const isText = value => typeof value === 'string' && value.trim().length > 0;
const isNullableText = value => value === null || typeof value === 'string';
const isPlaceId = value => typeof value === 'string' && PLACE_ID.test(value);
const isSha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value);
const isRevision = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_HISTORY_REVISION;
const isRevisionInput = value => /^(0|[1-9]\d*)$/.test(value) && isRevision(Number(value));
const isMappedinId = value => isText(value) && value.length <= 100 && !/[\u0000-\u001f\u007f]/.test(value);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCellCount = value => Number.isSafeInteger(value) && value >= 0;

function readCustomFields(definitions) {
  const fields = new Map();
  if (definitions === undefined) return fields;
  if (!Array.isArray(definitions) || definitions.length > 128) return null;
  for (const definition of definitions) {
    if (!isRecord(definition)) return null;
    const { id, label, type, required } = definition;
    if (typeof id !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(id) || ['constructor', 'prototype'].includes(id)) return null;
    const key = `custom.${id}`;
    if (fields.has(key) || !isText(label) ||
        label.length > 200 || !CUSTOM_VALUE_TYPES.has(type) || typeof required !== 'boolean') return null;
    fields.set(key, { label, type, required });
  }
  return fields;
}

function readMappedinId(value) {
  const text = value.trim();
  // Parse pasted links as text. The release and revision come from this admin view.
  if (/^(?:[a-z][\w+.-]*:\/\/|\/|\?)|\?location=/i.test(text)) {
    try {
      const url = new URL(text, window.location.origin);
      const locations = url.searchParams.getAll('location');
      if (['http:', 'https:'].includes(url.protocol) && locations.length === 1 && isMappedinId(locations[0])) {
        return locations[0];
      }
    } catch {
      return null;
    }
    return null;
  }
  return isMappedinId(text) ? text : null;
}

export function readLegacyQrDeepLink(params) {
  if (!['releaseId', 'location', 'historyRevision'].some(key => params.has(key))) return null;
  const releases = params.getAll('releaseId');
  const locations = params.getAll('location');
  const revisions = params.getAll('historyRevision');
  if (releases.length > 1 || (releases.length && !isPlaceId(releases[0])) ||
      locations.length !== 1 || !isMappedinId(locations[0]) ||
      revisions.length > 1 || (revisions.length && (!releases.length || !isRevisionInput(revisions[0])))) return false;
  return { releaseId: releases[0]?.toLowerCase(), mappedinId: locations[0], historyRevision: revisions[0] };
}

function candidateList(value) {
  return Array.isArray(value) && value.every(item => item && isPlaceId(item.placeId) &&
    isNullableText(item.name) && isNullableText(item.identityKind) && isNullableText(item.lifecycle) &&
    isNullableText(item.floorKey) && (item.areaListId === null || Number.isSafeInteger(item.areaListId)));
}

function selectedCandidates(candidates, ids) {
  return candidateList(candidates) && new Set(candidates.map(item => item.placeId)).size === candidates.length &&
    candidates.every(item => ids.includes(item.placeId));
}

function validLegacyReview(data, { mappedinId, historyRevision }) {
  if (data.mode !== 'staging-legacy-link-review' || data.mappedinId !== mappedinId ||
      !candidateList(data.candidates)) return false;
  if (data.historyRevision !== historyRevision || (data.kind !== undefined &&
      !['snapshot', 'reviewed-successors'].includes(data.kind)) ||
      (historyRevision !== undefined && data.kind === undefined) ||
      (historyRevision === undefined && data.kind === 'reviewed-successors') ||
      (data.predecessorPlaceIds !== undefined && (!Array.isArray(data.predecessorPlaceIds) ||
        !data.predecessorPlaceIds.every(isPlaceId)))) return false;
  const count = data.candidates.length;
  const expectedStatus = count === 0 ? 'missing' : count === 1 ? 'unique' : 'ambiguous';
  return data.status === expectedStatus;
}

function validPreview(data, { operation, fromPlaceIds, toPlaceIds }) {
  const selected = new Set([...fromPlaceIds, ...toPlaceIds]);
  if (data.mode !== 'staging-place-change-preview' || data.operation !== operation || data.applyAllowed !== false ||
      !isSha256(data.previewSha256) || !selectedCandidates(data.from, fromPlaceIds) ||
      !selectedCandidates(data.to, toPlaceIds) || !Array.isArray(data.blockers) ||
      !data.blockers.every(blocker => blocker && isText(blocker.code) && typeof blocker.detail === 'string' &&
        (blocker.placeId === undefined || (isPlaceId(blocker.placeId) && selected.has(blocker.placeId.toLowerCase())))) ||
      !Array.isArray(data.relations)) return false;

  // The preview projects only the Places found in the snapshot. Account for every omitted input.
  const from = new Set(data.from.map(item => item.placeId));
  const to = new Set(data.to.map(item => item.placeId));
  const missing = [...fromPlaceIds.filter(id => !from.has(id)), ...toPlaceIds.filter(id => !to.has(id))];
  const reportedMissing = new Set(data.blockers.filter(blocker => blocker.code === 'PLACE_NOT_IN_SNAPSHOT')
    .map(blocker => blocker.placeId?.toLowerCase()));
  if (reportedMissing.size !== missing.length || missing.some(id => !reportedMissing.has(id))) return false;
  if (missing.length) return data.relations.length === 0 && data.occupancy === null;

  const relationsValid = data.relations.every(relation => relation && operation !== 'move' &&
    relation.kind === operation && from.has(relation.fromPlaceId) && to.has(relation.toPlaceId));
  const occupancy = data.occupancy;
  const occupancyValid = occupancy === null || (operation === 'move' && occupancy &&
    from.has(occupancy.servicePlaceId) && to.has(occupancy.proposedPhysicalPlaceId) &&
    Array.isArray(occupancy.currentPhysicalPlaceIds) && occupancy.currentPhysicalPlaceIds.every(isPlaceId));
  return relationsValid && occupancyValid;
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function field(label, control) {
  const element = node('label', label);
  control.required = true;
  element.append(control);
  return element;
}

function selectOptions(select, placeholder, options) {
  const choices = [['', placeholder], ...options];
  if (select.options.length === choices.length &&
      choices.every(([value, label], index) => select.options[index].value === value && select.options[index].text === label)) return;
  const previous = select.value;
  select.replaceChildren(...choices.map(([value, label]) => new Option(label, value)));
  select.value = choices.some(([value]) => value === previous) ? previous : '';
}

function button(label, type = 'button') {
  const control = node('button', label, 'secondary-button');
  control.type = type;
  return control;
}

function evidenceRow(list, label, value) {
  const group = node('div');
  group.append(node('dt', label), node('dd', value));
  list.append(group);
}

function renderCandidates(container, title, candidates) {
  if (!candidates.length) return;
  const list = node('ul');
  for (const candidate of candidates) {
    const entry = node('li');
    const evidence = node('dl', undefined, 'release-details');
    evidenceRow(evidence, 'Place ID', candidate.placeId);
    evidenceRow(evidence, 'Loại định danh', candidate.identityKind || 'Chưa xác minh');
    evidenceRow(evidence, 'Vòng đời', candidate.lifecycle || 'Chưa xác minh');
    evidenceRow(evidence, 'Tầng', candidate.floorKey || 'Chưa xác định');
    evidenceRow(evidence, 'AreaList ID', candidate.areaListId ?? '—');
    entry.append(node('strong', candidate.name || 'Chưa có tên'), evidence);
    list.append(entry);
  }
  container.append(node('h5', title), list);
}

function localizedBlocker({ code, detail, placeId }) {
  if (code === 'PLACE_NOT_IN_SNAPSHOT') {
    return `Không tìm thấy Place ID ${placeId} trong bản chụp đã chọn.`;
  }
  if (code === 'ANCHORS_REQUIRED') {
    const floors = detail.match(/^Verify navigation anchors for the current physical floor\(s\) (.+) and target physical floor (.+)\.$/);
    if (floors) {
      const current = floors[1].split(', ').map(floor => floor === 'unrecorded' ? 'chưa ghi nhận' : floor).join(', ');
      const target = floors[2] === 'unrecorded' ? 'chưa ghi nhận' : floors[2];
      return `Xác minh các điểm neo dẫn đường ở tầng hiện tại ${current} và tầng đích ${target}.`;
    }
  }
  const copy = BLOCKER_COPY.get(code);
  if (!copy) return detail;
  return placeId ? `${copy} Place ID ${placeId}.` : copy;
}

function renderRelations(evidence, { relations, occupancy }) {
  for (const relation of relations) {
    evidenceRow(evidence, `Quan hệ ${OPERATIONS.get(relation.kind).toLowerCase()}`,
      `${relation.fromPlaceId} → ${relation.toPlaceId}`);
  }
  if (occupancy) {
    const { servicePlaceId, currentPhysicalPlaceIds, proposedPhysicalPlaceId } = occupancy;
    evidenceRow(evidence, 'Place ID dịch vụ', servicePlaceId);
    evidenceRow(evidence, 'Địa điểm vật lý hiện tại', currentPhysicalPlaceIds.join(', ') || 'Chưa ghi nhận');
    evidenceRow(evidence, 'Địa điểm vật lý đề xuất', proposedPhysicalPlaceId);
  }
}

function renderPreview(container, data) {
  renderCandidates(container, 'Địa điểm nguồn', data.from);
  renderCandidates(container, 'Địa điểm đích', data.to);
  const evidence = node('dl', undefined, 'release-details');
  renderRelations(evidence, data);
  for (const blocker of data.blockers) {
    evidenceRow(evidence, `Điều kiện chặn (${blocker.code})`, localizedBlocker(blocker));
  }
  evidenceRow(evidence, 'SHA-256 bản xem trước', data.previewSha256);
  container.append(evidence);
}

function readPreviewInput(operation, from, to) {
  if (!OPERATIONS.has(operation)) return null;
  const parsePlaceIds = csv => csv.split(',').map(id => id.trim().toLowerCase());
  const fromPlaceIds = parsePlaceIds(from);
  const toPlaceIds = parsePlaceIds(to);
  const selected = [...fromPlaceIds, ...toPlaceIds];
  if (!selected.every(isPlaceId) || new Set(selected).size !== selected.length ||
      fromPlaceIds.length > MAX_PLACE_IDS_PER_SIDE || toPlaceIds.length > MAX_PLACE_IDS_PER_SIDE) return null;
  const countsMatch = {
    split: fromPlaceIds.length === 1 && toPlaceIds.length >= 2,
    merge: fromPlaceIds.length >= 2 && toPlaceIds.length === 1,
    move: fromPlaceIds.length === 1 && toPlaceIds.length === 1
  };
  return countsMatch[operation] ? { operation, fromPlaceIds, toPlaceIds } : null;
}

function validDecision(item, customFields) {
  return item && (CONTENT_FIELDS.has(item.field) || customFields.has(item.field)) &&
    isPlaceId(item.targetPlaceId) && ACTIONS.has(item.action) &&
    (ACTIONS_WITH_SOURCE.has(item.action) ? isPlaceId(item.fromPlaceId) : item.fromPlaceId === undefined);
}

function sameDecision(a, b) {
  return a.field === b.field && a.targetPlaceId === b.targetPlaceId && a.action === b.action && a.fromPlaceId === b.fromPlaceId;
}

function sameIds(left, right) {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function validLedger(data, customFields) {
  return data.mode === 'staging-place-history' && isRevision(data.revision) &&
    Array.isArray(data.entries) && data.entries.length === data.revision && data.entries.every((entry, index) => {
      if (!entry || entry.revision !== index + 1 || !isText(entry.createdAt) || !isText(entry.actor) ||
          !Array.isArray(entry.fromPlaceIds) || !entry.fromPlaceIds.every(isPlaceId) ||
          !Array.isArray(entry.toPlaceIds) || !entry.toPlaceIds.every(isPlaceId) ||
          !readPreviewInput(entry.operation, entry.fromPlaceIds.join(','), entry.toPlaceIds.join(',')) ||
          !Array.isArray(entry.decisions) || !entry.decisions.every(item => validDecision(item, customFields)) ||
          !Array.isArray(entry.relations)) return false;
      const { operation, fromPlaceIds, toPlaceIds, occupancy } = entry;
      return entry.relations.every(relation => relation && operation !== 'move' && relation.kind === operation &&
        fromPlaceIds.includes(relation.fromPlaceId) && toPlaceIds.includes(relation.toPlaceId)) &&
        (occupancy === null || (occupancy && operation === 'move' &&
          fromPlaceIds.includes(occupancy.servicePlaceId) && toPlaceIds.includes(occupancy.proposedPhysicalPlaceId) &&
          Array.isArray(occupancy.currentPhysicalPlaceIds) && occupancy.currentPhysicalPlaceIds.every(isPlaceId)));
    });
}

function validContentPreview(content, decisions, customFields, complete) {
  if (!Array.isArray(content?.items) || !Array.isArray(content.blockers) ||
      !content.blockers.every(blocker => blocker && isText(blocker.code) && typeof blocker.detail === 'string')) return false;
  const seen = new Set();
  for (const item of content.items) {
    if (!validDecision(item, customFields)) return false;
    const index = decisions.findIndex(decision => sameDecision(item, decision));
    if (index === -1 || seen.has(index)) return false;
    seen.add(index);
    const custom = customFields.get(item.field);
    if (!custom) {
      if (![item.before, item.after].every(isNullableText) ||
          ![item.sourceBefore, item.sourceAfter].every(value => value === undefined || isNullableText(value))) return false;
      continue;
    }
    const validCell = key => {
      const value = item[key];
      const present = item[`${key}Present`];
      if (present === false) return value === null || value === undefined;
      return present === true && (value === null || CUSTOM_VALUE_TYPES.get(custom.type)(value));
    };
    if (!validCell('before') || !validCell('after')) return false;
    if (item.fromPlaceId ? !validCell('sourceBefore') || !validCell('sourceAfter') :
        ['sourceBefore', 'sourceAfter', 'sourceBeforePresent', 'sourceAfterPresent'].some(key => item[key] !== undefined)) return false;
  }
  return !complete || (!content.blockers.length && seen.size === decisions.length);
}

function validHistoryPreview(data, detail, selection, payload, customFields) {
  const { plan, content } = data;
  return data.mode === 'staging-place-history-preview' && data.revision === payload.expectedRevision &&
    typeof data.canSave === 'boolean' && isSha256(data.reviewSha256) && plan?.releaseId === detail.releaseId &&
    plan.manifestSha256 === detail.manifestSha256 && plan.sourceKey === SOURCE_KEY && plan.readOnly === true &&
    plan.navigationAllowed === false && validPreview(plan, selection) &&
    validContentPreview(content, payload.decisions, customFields, data.canSave);
}

function fieldLabel(key, customFields) {
  const custom = customFields.get(key);
  return custom ? `${custom.label} (${custom.type}${custom.required ? ' · Bắt buộc' : ''})` : CONTENT_FIELDS.get(key);
}

function renderDecision(container, decision, customFields) {
  const { field, action, targetPlaceId, fromPlaceId } = decision;
  const details = node('dl', undefined, 'release-details');
  evidenceRow(details, 'Place ID nhận nội dung', targetPlaceId);
  if (fromPlaceId) evidenceRow(details, 'Place ID lấy nội dung', fromPlaceId);
  for (const [key, label] of [['before', 'Đích trước'], ['after', 'Đích sau'],
    ['sourceBefore', 'Nguồn trước'], ['sourceAfter', 'Nguồn sau']]) {
    const value = decision[key];
    if (customFields.has(field) && decision[`${key}Present`] === false) evidenceRow(details, label, 'Chưa có giá trị');
    else if (value === null) evidenceRow(details, label, 'Trống (null)');
    else if (value === '') evidenceRow(details, label, 'Chuỗi rỗng');
    else if (value !== undefined) evidenceRow(details, label, isRecord(value) ? JSON.stringify(value) : value);
  }
  container.append(node('strong', `${fieldLabel(field, customFields)} · ${ACTIONS.get(action)}`), details);
}

function renderContentEvidence(container, content, customFields) {
  for (const item of content.items) renderDecision(container, item, customFields);
  const evidence = node('dl', undefined, 'release-details');
  for (const blocker of content.blockers) evidenceRow(evidence, `Điều kiện chặn nội dung (${blocker.code})`, blocker.detail);
  container.append(evidence);
  return evidence;
}

function renderLedger(container, ledger, customFields) {
  container.replaceChildren(node('h5', `Lịch sử đã lưu · Revision ${ledger.revision}`));
  if (!ledger.entries.length) container.append(node('p', 'Chưa có đề xuất đã lưu.'));
  for (const entry of ledger.entries.slice().reverse()) {
    const article = node('article');
    const evidence = node('dl', undefined, 'release-details');
    evidenceRow(evidence, 'Thời điểm', entry.createdAt);
    evidenceRow(evidence, 'Người lưu', entry.actor);
    evidenceRow(evidence, 'Place ID nguồn', entry.fromPlaceIds.join(', '));
    evidenceRow(evidence, 'Place ID đích', entry.toPlaceIds.join(', '));
    renderRelations(evidence, entry);
    article.append(node('h6', `Revision ${entry.revision} · ${OPERATIONS.get(entry.operation)}`), evidence);
    for (const decision of entry.decisions) renderDecision(article, decision, customFields);
    container.append(article);
  }
}

function setMessage(element, message = '', error = false) {
  element.textContent = message;
  element.classList.toggle('error', error);
}

function createCandidateWriter({ path, detail, request, uuid, attempts, operation, readIntent, isVisible, onCreated, update }) {
  const rollback = operation === 'rollback';
  const action = rollback ? 'khôi phục bản ứng viên' : 'tạo bản ứng viên';
  const confirm = button(`Xác nhận ${action}`);
  confirm.disabled = true;
  const status = node('p', '', 'form-message');
  status.setAttribute('role', 'status');
  const result = node('dl', undefined, 'release-details');
  const key = `${path}:${detail.manifestSha256}`;
  const pending = () => attempts.get(key);
  let working = false;
  let completed = false;

  function sync() {
    confirm.disabled = working || completed || !isVisible() || !(pending() || readIntent());
    confirm.textContent = pending() && !working ? `Thử lại ${action}` : `Xác nhận ${action}`;
  }

  function reset() {
    if (!pending()) {
      completed = false;
      result.replaceChildren();
      setMessage(status);
    }
  }

  confirm.addEventListener('click', async () => {
    if (confirm.disabled || !isVisible()) return;
    let attempt = pending();
    if (!attempt) {
      const intent = readIntent();
      if (!intent) return;
      attempt = { ...intent, payload: { ...intent.payload, idempotencyKey: uuid() } };
      attempts.set(key, attempt);
    }
    working = true;
    setMessage(status, `Đang ${action}…`);
    update();
    // A detail reopened during a write can await the same response.
    const send = attempt.send ??= Promise.resolve().then(() =>
      request(path, { method: 'POST', body: JSON.stringify(attempt.payload) }));
    try {
      const data = await send;
      if (!confirm.isConnected || pending() !== attempt) return;
      if (data?.mode !== 'staging-wp08-content-candidate' || data.operation !== operation ||
          data.baseReleaseId !== attempt.baseReleaseId || data.historyRevision !== attempt.historyRevision ||
          !isPlaceId(data.candidateReleaseId) || [detail.releaseId, attempt.baseReleaseId].includes(data.candidateReleaseId) ||
          !isSha256(data.candidateManifestSha256) || !isCellCount(data.changedCells) ||
          (attempt.changedCells !== undefined && data.changedCells !== attempt.changedCells) ||
          data.applyAllowed !== false || data.navigationAllowed !== false) {
        setMessage(status, `${INVALID_RESPONSE} Hãy thử lại cùng yêu cầu.`, true);
        return;
      }
      attempts.delete(key);
      completed = true;
      evidenceRow(result, 'Release ID bản ứng viên mới', data.candidateReleaseId);
      evidenceRow(result, 'SHA-256 manifest bản ứng viên', data.candidateManifestSha256);
      setMessage(status, rollback ? 'Đã tạo bản ứng viên khôi phục.' : 'Đã tạo bản ứng viên nội dung.');
      onCreated();
    } catch (error) {
      if (!confirm.isConnected || pending() !== attempt) return;
      if (!error?.status || error.status >= 500) {
        setMessage(status, 'Chưa xác nhận được kết quả. Hãy thử lại cùng yêu cầu.', true);
      } else {
        attempts.delete(key);
        completed = true;
        setMessage(status, error.status === 409
          ? 'Dữ liệu đã ghim đã thay đổi. Hãy tải lại bản chụp hoặc lịch sử để rà soát.'
          : `Không thể ${action}. Hãy tải lại dữ liệu và rà soát.`, true);
      }
    } finally {
      if (attempt.send === send) attempt.send = null;
      working = false;
      if (confirm.isConnected) update();
    }
  });
  return { confirm, status, result, pending, reset, sync };
}

function createCandidatePreviewView({ detail, request, uuid, attempts, onCreated, isVisible }) {
  const path = `/admin/releases/${encodeURIComponent(detail.releaseId)}/place-candidate`;
  const scope = { sourceKey: SOURCE_KEY, expectedManifestSha256: detail.manifestSha256 };
  const panel = node('section', undefined, 'form-grid');
  const revision = node('select');
  const preview = button('Xem trước bản ứng viên');
  const status = node('p', '', 'form-message');
  status.setAttribute('role', 'status');
  const results = node('div');
  let ledger = null;
  let customFields = new Map();
  let sequence = 0;
  let loading = false;
  let intent = null;
  const writer = createCandidateWriter({
    path, detail, request, uuid, attempts, operation: 'apply',
    readIntent: () => intent, isVisible, onCreated, update
  });
  panel.append(node('h5', 'Bản ứng viên nội dung'), field('Revision đã lưu', revision), preview, status, results,
    writer.confirm, writer.status, writer.result);

  function update() {
    const pending = writer.pending();
    panel.hidden = !ledger?.entries.length && !pending && !writer.result.childElementCount;
    revision.disabled = !!pending;
    preview.disabled = loading || !revision.value || !!pending;
    writer.sync();
  }

  function reset() {
    sequence++;
    loading = false;
    intent = null;
    results.replaceChildren();
    setMessage(status);
    update();
  }

  function setLedger(data, fields) {
    ledger = data;
    customFields = fields;
    const pendingRevision = writer.pending()?.historyRevision;
    const entries = ledger?.entries.map(entry => entry.revision) ?? [];
    if (pendingRevision && !entries.includes(pendingRevision)) entries.push(pendingRevision);
    selectOptions(revision, 'Chọn revision đã lưu', entries.reverse().map(value => [String(value), `Revision ${value}`]));
    if (pendingRevision) {
      revision.value = String(pendingRevision);
      if (!writer.status.textContent) setMessage(writer.status, 'Có yêu cầu tạo bản ứng viên đang chờ xác nhận kết quả.');
    }
    reset();
  }

  revision.addEventListener('change', () => { writer.reset(); reset(); });
  preview.addEventListener('click', async () => {
    if (preview.disabled || !isVisible()) return;
    const entry = ledger?.entries.find(item => String(item.revision) === revision.value);
    if (!entry) return;
    writer.reset();
    reset();
    const token = sequence;
    const current = () => token === sequence && isVisible() && String(entry.revision) === revision.value;
    loading = true;
    setMessage(status, 'Đang xem trước bản ứng viên…');
    update();
    try {
      const params = new URLSearchParams({ ...scope, historyRevision: entry.revision });
      const data = await request(`${path}?${params}`, { method: 'GET' });
      if (!current()) return;
      if (data?.mode !== 'staging-wp08-content-candidate-preview' || data.releaseId !== detail.releaseId ||
          data.manifestSha256 !== detail.manifestSha256 || data.historyRevision !== entry.revision ||
          !isRevision(data.historyHeadRevision) || data.historyHeadRevision < ledger.revision || !isSha256(data.reviewSha256) ||
          typeof data.canApply !== 'boolean' || !isCellCount(data.changedCells) || (data.canApply && data.changedCells === 0) ||
          data.applyAllowed !== false || data.navigationAllowed !== false ||
          !validContentPreview(data.content, entry.decisions, customFields, data.canApply)) {
        setMessage(status, INVALID_RESPONSE, true);
        return;
      }
      const evidence = renderContentEvidence(results, data.content, customFields);
      evidenceRow(evidence, 'Revision được chọn / revision hiện tại', `${data.historyRevision} / ${data.historyHeadRevision}`);
      evidenceRow(evidence, 'Số ô nội dung thay đổi', data.changedCells);
      evidenceRow(evidence, 'SHA-256 rà soát bản ứng viên', data.reviewSha256);
      if (data.canApply) {
        intent = { baseReleaseId: detail.releaseId, historyRevision: data.historyRevision, changedCells: data.changedCells,
          payload: { ...scope, historyRevision: data.historyRevision, historyHeadRevision: data.historyHeadRevision,
            reviewSha256: data.reviewSha256 } };
      }
      setMessage(status, data.canApply ? 'Có thể tạo bản ứng viên nội dung.' : 'Chưa đủ điều kiện tạo bản ứng viên.', !data.canApply);
    } catch (error) {
      if (current()) setMessage(status, error?.status === 409
        ? 'Dữ liệu đã ghim đã thay đổi. Hãy tải lại lịch sử.'
        : 'Không xem trước được bản ứng viên. Vui lòng thử lại.', true);
    } finally {
      if (token === sequence) {
        loading = false;
        update();
      }
    }
  });
  update();
  return { panel, setLedger, reset, update };
}

function createCandidateRollbackView({ detail, request, uuid, attempts, onCreated }) {
  const marker = detail.manifest?.wp08Candidate;
  if (marker?.operation !== 'apply' || !isPlaceId(marker.baseReleaseId) || marker.baseReleaseId === detail.releaseId ||
      !isSha256(marker.baseManifestSha256) || !isRevision(marker.historyRevision) || marker.historyRevision === 0) return null;
  const panel = node('section', undefined, 'form-grid');
  const start = button('Khôi phục bản ứng viên');
  const controls = node('div');
  const cancel = button('Hủy xác nhận khôi phục');
  let confirming = false;
  const writer = createCandidateWriter({
    path: `/admin/releases/${encodeURIComponent(detail.releaseId)}/place-candidate/rollback`,
    detail, request, uuid, attempts, operation: 'rollback', isVisible: () => panel.isConnected, onCreated, update,
    readIntent: () => confirming ? { baseReleaseId: marker.baseReleaseId, historyRevision: marker.historyRevision,
      payload: { sourceKey: SOURCE_KEY, expectedManifestSha256: detail.manifestSha256 } } : null
  });
  function update() {
    start.hidden = confirming || !!writer.pending();
    controls.hidden = !start.hidden;
    cancel.hidden = !!writer.pending() || !!writer.result.childElementCount;
    writer.sync();
  }
  start.addEventListener('click', () => { confirming = true; writer.reset(); update(); writer.confirm.focus(); });
  cancel.addEventListener('click', () => { confirming = false; writer.reset(); update(); start.focus(); });
  controls.append(node('p', `Tạo bản ứng viên khôi phục từ bản gốc ${marker.baseReleaseId}.`, 'release-help'),
    writer.confirm, cancel);
  panel.append(start, controls, writer.status, writer.result);
  queueMicrotask(update);
  return panel;
}

function createPlaceHistoryView({ detail, request, uuid, readSelection, selectionControls, attempts, onCreated, isOpen }) {
  const { releaseId, manifestSha256 } = detail;
  const path = `/admin/releases/${encodeURIComponent(releaseId)}/place-history`;
  const scope = { sourceKey: SOURCE_KEY, expectedManifestSha256: manifestSha256 };
  const panel = node('details');
  const refresh = button('Tải lại lịch sử');
  const ledgerStatus = node('p', '', 'form-message');
  const ledgerResults = node('div');
  const form = node('form', undefined, 'form-grid');
  const title = node('h5', 'Quyết định nội dung theo trường');
  title.id = 'release-field-decisions-title';
  form.setAttribute('aria-labelledby', title.id);
  const editor = node('fieldset', undefined, 'form-grid');
  editor.style.minInlineSize = '0';
  const add = button('Thêm quyết định');
  const reviewButton = button('Rà soát đề xuất', 'submit');
  const save = button('Lưu đề xuất');
  const status = node('p', '', 'form-message');
  const results = node('div');
  for (const message of [ledgerStatus, status]) message.setAttribute('role', 'status');
  editor.append(node('legend', 'Quyết định nội dung'), add);
  form.append(title, node('p', 'Chọn thao tác và Place ID ở phần xem trước phía trên. Khi di chuyển dịch vụ, nội dung vẫn thuộc Place ID của dịch vụ.',
    'release-help'), editor, reviewButton, save, status, results);
  panel.append(node('summary', 'Đề xuất và lịch sử địa điểm'), form, refresh, ledgerStatus, ledgerResults);
  const candidate = Object.hasOwn(detail.manifest ?? {}, 'wp08Candidate') ? null :
    createCandidatePreviewView({ detail, request, uuid, attempts, onCreated, isVisible: () => isOpen() && panel.open });
  if (candidate) panel.append(candidate.panel);

  const rows = [];
  const maxRows = CONTENT_FIELDS.size * MAX_PLACE_IDS_PER_SIDE;
  let ledger = null;
  let customFields = new Map();
  let reviewed = null;
  let attempt = null;
  let loading = false;
  let reviewing = false;
  let saving = false;
  let sequence = 0;

  const say = setMessage;

  function pinMatches(data) {
    return data?.releaseId === releaseId && data.manifestSha256 === manifestSha256 &&
      data.applyAllowed === false && data.navigationAllowed === false;
  }

  function readDecisions() {
    const decisions = rows.map(({ key, action, target, source }) => ({
      field: key.value, action: action.value, targetPlaceId: target.value,
      ...(ACTIONS_WITH_SOURCE.has(action.value) && { fromPlaceId: source.value })
    }));
    const keys = new Set(decisions.map(item => `${item.targetPlaceId}:${item.field}`));
    return decisions.every(item => validDecision(item, customFields)) && keys.size === decisions.length ? decisions : null;
  }

  function update() {
    const selection = readSelection();
    const targets = selection ? (selection.operation === 'move' ? selection.fromPlaceIds : selection.toPlaceIds) : [];
    const sources = selection?.operation !== 'move' ? selection?.fromPlaceIds ?? [] : [];
    const fields = [...CONTENT_FIELDS, ...Array.from(customFields.keys(), key => [key, fieldLabel(key, customFields)])];
    for (const row of rows) {
      selectOptions(row.key, 'Chọn trường nội dung', fields);
      if (!sources.length && ACTIONS_WITH_SOURCE.has(row.action.value)) row.action.value = '';
      selectOptions(row.action, 'Chọn quyết định', [...ACTIONS].filter(([action]) =>
        sources.length || !ACTIONS_WITH_SOURCE.has(action)));
      selectOptions(row.target, 'Chọn Place ID nhận nội dung', targets.map(id => [id, id]));
      selectOptions(row.source, 'Chọn Place ID lấy nội dung', sources.map(id => [id, id]));
      row.sourceLabel.hidden = !ACTIONS_WITH_SOURCE.has(row.action.value);
      row.source.disabled = row.sourceLabel.hidden;
    }
    refresh.disabled = loading || saving || !!attempt;
    editor.disabled = saving || !!attempt;
    for (const control of selectionControls) control.disabled = editor.disabled;
    add.disabled = rows.length >= maxRows;
    reviewButton.disabled = !ledger || loading || reviewing || saving || !!attempt || !selection || !readDecisions();
    save.disabled = !reviewed?.canSave || reviewing || saving;
    save.textContent = attempt && !saving ? 'Thử lại cùng đề xuất' : 'Lưu đề xuất';
  }

  function resetReview() {
    sequence++;
    reviewing = false;
    reviewed = null;
    attempt = null;
    results.replaceChildren();
    say(status);
  }

  function edit() {
    if (saving || attempt) return;
    resetReview();
    update();
  }

  function addDecision() {
    const group = node('fieldset', undefined, 'form-grid');
    group.style.minInlineSize = '0';
    const key = node('select');
    const action = node('select');
    const target = node('select');
    const source = node('select');
    const sourceLabel = field('Place ID lấy nội dung', source);
    const remove = button('Bỏ quyết định');
    const row = { key, action, target, source, sourceLabel };
    remove.addEventListener('click', () => {
      rows.splice(rows.indexOf(row), 1);
      group.remove();
      edit();
    });
    group.append(node('legend', 'Quyết định theo trường'), field('Trường nội dung', key),
      field('Hành động nội dung', action), field('Place ID nhận nội dung', target), sourceLabel, remove);
    rows.push(row);
    editor.insertBefore(group, add);
    edit();
    key.focus();
  }

  async function loadHistory() {
    if (!panel.isConnected || loading || saving || attempt) return;
    resetReview();
    loading = true;
    ledger = null;
    candidate?.setLedger(null, customFields);
    ledgerResults.replaceChildren();
    say(ledgerStatus, 'Đang tải lịch sử địa điểm…');
    update();
    try {
      const data = await request(`${path}?${new URLSearchParams(scope)}`, { method: 'GET' });
      if (!panel.isConnected) return;
      const fields = readCustomFields(data?.customFields);
      if (!pinMatches(data) || !fields || !validLedger(data, fields)) {
        say(ledgerStatus, INVALID_RESPONSE, true);
        return;
      }
      ledger = data;
      customFields = fields;
      renderLedger(ledgerResults, ledger, customFields);
      candidate?.setLedger(ledger, customFields);
      say(ledgerStatus);
    } catch {
      if (panel.isConnected) say(ledgerStatus, 'Không tải được lịch sử địa điểm. Hãy tải lại lịch sử.', true);
    } finally {
      loading = false;
      if (panel.isConnected) update();
    }
  }

  function conflict(error) {
    resetReview();
    ledger = null;
    candidate?.setLedger(null, customFields);
    say(status, error?.message ? `Không thể tiếp tục đề xuất. ${error.message}` : 'Dữ liệu rà soát đã thay đổi.', true);
    say(ledgerStatus, 'Hãy tải lại lịch sử và rà soát đề xuất trước khi lưu.', true);
  }

  async function reviewProposal(event) {
    event.preventDefault();
    if (reviewButton.disabled || !panel.open || !panel.isConnected) return;
    const selection = readSelection();
    const { operation, fromPlaceIds, toPlaceIds } = selection;
    const payload = { ...scope, expectedRevision: ledger.revision, operation,
      fromPlaceIds: fromPlaceIds.join(','), toPlaceIds: toPlaceIds.join(','), decisions: readDecisions() };
    resetReview();
    const token = sequence;
    const current = () => token === sequence && panel.isConnected;
    reviewing = true;
    say(status, 'Đang rà soát đề xuất…');
    update();
    try {
      const data = await request(`${path}/preview`, { method: 'POST', body: JSON.stringify(payload) });
      if (!current()) return;
      if (!pinMatches(data) || !validHistoryPreview(data, detail, selection, payload, customFields)) {
        say(status, INVALID_RESPONSE, true);
        return;
      }
      reviewed = { payload, canSave: data.canSave, reviewSha256: data.reviewSha256 };
      renderPreview(results, data.plan);
      const evidence = renderContentEvidence(results, data.content, customFields);
      evidenceRow(evidence, 'Revision lịch sử đã rà soát', data.revision);
      evidenceRow(evidence, 'SHA-256 rà soát đề xuất', data.reviewSha256);
      say(status, data.canSave ? 'Đã rà soát. Có thể lưu đề xuất vào lịch sử quản trị.' : 'Đề xuất chưa đủ điều kiện lưu.', !data.canSave);
    } catch (error) {
      if (!current()) return;
      if (error?.status === 409) conflict(error);
      else say(status, 'Không rà soát được đề xuất. Vui lòng thử lại.', true);
    } finally {
      if (token === sequence) reviewing = false;
      if (panel.isConnected) update();
    }
  }

  async function saveProposal() {
    if (save.disabled || !panel.open || !panel.isConnected) return;
    const { payload, reviewSha256 } = reviewed;
    const { fromPlaceIds, toPlaceIds, operation, expectedRevision, decisions } = payload;
    attempt ??= { ...payload, reviewSha256, idempotencyKey: uuid() };
    saving = true;
    say(status, 'Đang lưu đề xuất vào lịch sử quản trị…');
    update();
    try {
      const data = await request(path, { method: 'POST', body: JSON.stringify(attempt) });
      if (!panel.isConnected) return;
      const entry = data?.entries?.[expectedRevision];
      if (!pinMatches(data) || !validLedger(data, customFields) || !entry || entry.operation !== operation ||
          !sameIds(entry.fromPlaceIds, fromPlaceIds.split(',')) || !sameIds(entry.toPlaceIds, toPlaceIds.split(',')) ||
          entry.decisions.length !== decisions.length || !entry.decisions.every((item, index) => sameDecision(item, decisions[index]))) {
        say(status, INVALID_RESPONSE, true);
        return;
      }
      ledger = data;
      resetReview();
      renderLedger(ledgerResults, ledger, customFields);
      candidate?.setLedger(ledger, customFields);
      say(status, `Đã lưu đề xuất ở revision ${entry.revision}.`);
    } catch (error) {
      if (!panel.isConnected) return;
      if (error?.status === 409) conflict(error);
      else if (!error?.status || error.status >= 500) say(status, 'Chưa xác nhận được kết quả lưu. Hãy thử lại cùng đề xuất.', true);
      else {
        resetReview();
        say(status, 'Không lưu được đề xuất. Hãy rà soát lại trước khi lưu.', true);
      }
    } finally {
      saving = false;
      if (panel.isConnected) update();
    }
  }

  for (const control of [...selectionControls, form]) {
    control.addEventListener('input', edit);
    control.addEventListener('change', edit);
  }
  add.addEventListener('click', addDecision);
  refresh.addEventListener('click', loadHistory);
  panel.addEventListener('toggle', () => {
    if (!panel.open) candidate?.reset();
    else if (!ledger) void loadHistory();
    candidate?.update();
  });
  form.addEventListener('submit', reviewProposal);
  save.addEventListener('click', saveProposal);
  update();
  return { panel, hideCandidate: () => candidate?.reset(), updateCandidate: () => candidate?.update() };
}

export function createPlaceChangeReviewView({ detail, request, uuid, qr, attempts = new Map(), onCreated = () => {} }) {
  const { releaseId, manifestSha256 } = detail;
  const panel = node('section', undefined, 'release-actions');
  panel.id = 'release-place-change-review';
  const toggle = node('button', 'Rà soát thay đổi địa điểm', 'secondary-button');
  toggle.type = 'button';
  const body = node('div');
  body.id = 'release-place-change-tools';
  body.hidden = true;
  toggle.setAttribute('aria-controls', body.id);
  toggle.setAttribute('aria-expanded', 'false');
  body.append(node('p', `Rà soát dữ liệu từ nguồn ${SOURCE_KEY} trong bản chụp đã chọn.`, 'release-help'));
  panel.append(toggle, body);

  function addTool({ heading, fields, submitLabel, endpoint, readInput, validate, render }) {
    const form = node('form', undefined, 'form-grid');
    const title = node('h4', heading);
    title.id = `release-review-${endpoint}-title`;
    form.setAttribute('aria-labelledby', title.id);
    const submit = node('button', submitLabel, 'secondary-button');
    submit.type = 'submit';
    const status = node('p', '', 'form-message');
    status.setAttribute('role', 'status');
    const results = node('div');
    form.append(title, ...fields, submit, status, results);
    body.append(form);

    let sequence = 0;
    const message = (text, error = false) => {
      status.textContent = text;
      status.classList.toggle('error', error);
    };
    const reset = () => {
      sequence++;
      results.replaceChildren();
      message('');
      submit.disabled = !readInput();
    };
    form.addEventListener('input', reset);
    form.addEventListener('change', reset);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const input = readInput();
      if (!input || submit.disabled || body.hidden || !panel.isConnected) return;
      const token = ++sequence;
      const current = () => token === sequence && !body.hidden && panel.isConnected;
      submit.disabled = true;
      results.replaceChildren();
      message('Đang đọc dữ liệu từ bản chụp…');
      const params = new URLSearchParams({ sourceKey: SOURCE_KEY, expectedManifestSha256: manifestSha256 });
      for (const [key, value] of Object.entries(input)) {
        params.set(key, Array.isArray(value) ? value.join(',') : value);
      }
      try {
        const data = await request(`/admin/releases/${encodeURIComponent(releaseId)}/${endpoint}?${params}`, { method: 'GET' });
        if (!current()) return;
        if (data?.releaseId !== releaseId || data.manifestSha256 !== manifestSha256 || data.sourceKey !== SOURCE_KEY ||
            data.readOnly !== true || data.navigationAllowed !== false || !validate(data, input)) {
          message(INVALID_RESPONSE, true);
          return;
        }
        message(render(results, data));
      } catch (error) {
        if (!current()) return;
        message(error?.status === 409 ? 'Dữ liệu đã ghim không còn khớp. Hãy chọn lại bản chụp.'
          : 'Không tải được dữ liệu rà soát. Vui lòng thử lại.', true);
      } finally {
        if (current()) submit.disabled = !readInput();
      }
    });
    reset();
    return { reset, submit: () => form.requestSubmit() };
  }

  const mappedin = node('input');
  mappedin.autocomplete = 'off';
  mappedin.placeholder = 'ID hoặc URL QR cũ';
  const historyRevision = node('input');
  historyRevision.inputMode = 'numeric';
  const revisionField = field('Revision lịch sử (tùy chọn)', historyRevision);
  historyRevision.required = false;
  const legacyTool = addTool({
    heading: 'Liên kết Mappedin cũ',
    fields: [field('Mappedin ID cũ', mappedin), revisionField],
    submitLabel: 'Tra cứu liên kết cũ',
    endpoint: 'legacy-link',
    readInput() {
      const mappedinId = qr?.mappedinId === mappedin.value ? qr.mappedinId : readMappedinId(mappedin.value);
      const revision = historyRevision.value.trim();
      if (!mappedinId || (revision && !isRevisionInput(revision))) return null;
      return { mappedinId, ...(revision && { historyRevision: Number(revision) }) };
    },
    validate: validLegacyReview,
    render(container, data) {
      const successors = data.kind === 'reviewed-successors';
      if (data.historyRevision !== undefined) {
        const evidence = node('dl', undefined, 'release-details');
        evidenceRow(evidence, 'Revision lịch sử', data.historyRevision);
        if (data.predecessorPlaceIds?.length) evidenceRow(evidence, 'Place ID tiền nhiệm', data.predecessorPlaceIds.join(', '));
        container.append(evidence);
      }
      renderCandidates(container, successors ? 'Địa điểm kế nhiệm đã rà soát' : 'Kết quả tra cứu', data.candidates);
      if (!successors) return LEGACY_STATUS.get(data.status);
      return data.candidates.length ? 'Đã tải các địa điểm kế nhiệm để đối chiếu.' : 'Không tìm thấy địa điểm kế nhiệm.';
    }
  });

  const operation = node('select');
  for (const [value, label] of [['', 'Chọn thao tác'], ...OPERATIONS]) {
    const option = node('option', label);
    option.value = value;
    operation.append(option);
  }
  const from = node('input');
  const to = node('input');
  const idsHelp = node('p',
    'Nhập các Place ID (UUID) khác nhau, cách nhau bằng dấu phẩy. Tách từ 1 nguồn đến 2–5 đích. Gộp từ 2–5 nguồn đến 1 đích. Di chuyển từ 1 nguồn đến 1 đích.',
    'release-help');
  idsHelp.id = 'release-place-change-ids-help';
  for (const input of [from, to]) {
    input.autocomplete = 'off';
    input.setAttribute('aria-describedby', idsHelp.id);
  }
  const readSelection = () => readPreviewInput(operation.value, from.value, to.value);
  const previewTool = addTool({
    heading: 'Bản xem trước thay đổi',
    fields: [field('Thao tác', operation), field('Place ID nguồn', from), field('Place ID đích', to), idsHelp],
    submitLabel: 'Xem trước thay đổi',
    endpoint: 'place-change-preview',
    readInput: readSelection,
    validate: validPreview,
    render(container, data) {
      renderPreview(container, data);
      return 'Đã tải bản xem trước để rà soát.';
    }
  });

  const history = createPlaceHistoryView({ detail, request, uuid, readSelection, selectionControls: [operation, from, to],
    attempts, onCreated, isOpen: () => panel.isConnected && !body.hidden });
  body.append(history.panel);
  const rollback = createCandidateRollbackView({ detail, request, uuid, attempts, onCreated });
  if (rollback) panel.prepend(rollback);
  if (qr) {
    mappedin.value = qr.mappedinId;
    historyRevision.value = qr.historyRevision ?? '';
    body.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    legacyTool.reset();
    // The caller inserts the panel into the pinned release detail synchronously.
    queueMicrotask(() => { if (panel.isConnected && !body.hidden) legacyTool.submit(); });
  }
  toggle.addEventListener('click', () => {
    body.hidden = !body.hidden;
    toggle.setAttribute('aria-expanded', String(!body.hidden));
    if (body.hidden) {
      legacyTool.reset();
      previewTool.reset();
      history.hideCandidate();
    }
    history.updateCandidate();
  });
  return panel;
}
