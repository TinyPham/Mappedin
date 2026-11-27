const API = '/admin/category-planning';
const SOURCE = 'legacy-import:v1';
const locales = { vi: 'Tiếng Việt', en: 'Tiếng Anh', zh: 'Tiếng Trung', ja: 'Tiếng Nhật', ko: 'Tiếng Hàn' };
const kinds = { group: 'Nhóm', subcategory: 'Danh mục con' };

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
    value.publishAllowed === false && value.publicRuntimeAllowed === false;
}

function isSnapshot(value) {
  return stagingOnly(value, 'staging-category-planning') && value.sourceKey === SOURCE &&
    ['drafts', 'legacyGroups', 'legacySubcategories', 'profileFields'].every(key => Array.isArray(value[key]) &&
      value[key].every(item => item && typeof item === 'object' && !Array.isArray(item)));
}

function sameRecord(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' ||
      Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && sameRecord(left[key], right[key]));
}

function appendRow(body, values) {
  const row = body.insertRow();
  for (const value of values) row.insertCell().textContent = value ?? '—';
  return row;
}

function parentKey(parent) {
  return parent ? `${parent.kind}:${parent.id}` : '';
}

function isRelativeIcon(value) {
  return value === null || (value.length <= 500 && !/[\u0000-\u001f\u007f\\:%?#]/.test(value) &&
    value.split('/').every(segment => segment && segment === segment.trim() && segment !== '.' && segment !== '..'));
}

export function createCategoryPlanningView({ request }) {
  const el = name => document.getElementById(`category-planning-${name}`);
  const panel = document.getElementById('section-categories');
  const form = el('form');
  const editor = el('editor');
  const parentSelect = el('parent');
  const templateFields = el('template-fields');
  let controller = null;
  let writable = false;
  let snapshot = null;
  let editing = null;
  let reviewed = null;
  let attempt = null;
  let busy = false;
  let blocked = false;

  function notice(message = '', error = false) {
    el('message').textContent = message;
    el('message').classList.toggle('error', error);
  }

  function parentLabel(parent) {
    if (!parent) return null;
    const legacy = parent.kind === 'legacy';
    const group = (legacy ? snapshot.legacyGroups : snapshot.drafts).find(item => item.id === parent.id);
    const name = group?.names?.vi || group?.names?.en;
    const reference = `${legacy ? 'Legacy' : 'Bản nháp'} #${parent.id}`;
    return name ? `${name} · ${reference}` : reference;
  }

  function templateLabels(ids) {
    return ids?.length ? ids.map(id => snapshot.profileFields.find(field => field.id === id)?.label ?? id).join(', ') : null;
  }

  function sync() {
    const locked = !snapshot || !writable || busy || blocked || Boolean(attempt);
    for (const input of form.querySelectorAll('input, select')) {
      input.disabled = locked || Boolean(input.closest('[hidden]')) || (input === parentSelect && Boolean(editing?.fixedParent));
    }
    for (const button of panel.querySelectorAll('[data-category-mutation]')) button.disabled = locked;
    el('new-group').disabled = locked;
    el('new-subcategory').disabled = locked || !(snapshot?.legacyGroups.length ||
      snapshot?.drafts.some(item => item.kind === 'group' && !item.archived));
    el('preview').disabled = locked;
    el('cancel').disabled = busy || Boolean(attempt);
    el('refresh').disabled = busy || Boolean(attempt);
    el('review').hidden = !reviewed;
    el('apply').hidden = !reviewed || blocked || Boolean(attempt);
    el('apply').disabled = locked;
    el('retry').hidden = !attempt || busy;
    el('retry').disabled = !attempt || busy;
    panel.setAttribute('aria-busy', String(busy));
  }

  function forgetDraft() {
    editing = null;
    reviewed = null;
    editor.hidden = true;
    form.reset();
    parentSelect.replaceChildren();
    templateFields.replaceChildren();
    el('edit-target').textContent = '';
    el('review-body').replaceChildren();
  }

  function openDraft(action, kind, { record = null, legacy = null } = {}) {
    if (!snapshot || !writable || busy || blocked || attempt) return;
    const isChild = kind === 'subcategory';
    const legacyParent = legacy && isChild ? { kind: 'legacy', id: legacy.categoryId } : null;
    const source = record ?? legacy;
    const legacyId = record?.legacyId ?? legacy?.id ?? null;
    const currentParent = record?.parent ?? legacyParent;
    const fixedParent = legacyId === null ? null : currentParent;
    forgetDraft();
    editing = { action, kind, id: record?.id ?? uuid(), record, legacy, legacyId, fixedParent };
    editor.hidden = false;
    const verb = { create: 'Thêm', update: 'Sửa', archive: 'Lưu trữ' }[action];
    el('editor-title').textContent = `${verb} ${kinds[kind].toLowerCase()} quy hoạch`;
    el('edit-target').hidden = !source;
    el('edit-target').textContent = source ? `${source.names?.vi || source.names?.en || 'Chưa đặt tên'} · ${legacy ? 'Legacy' : 'Bản nháp'} #${source.id}` : '';
    el('metadata').hidden = action === 'archive';
    el('child-fields').hidden = !isChild;
    for (const locale of Object.keys(locales)) el(`name-${locale}`).value = source?.names?.[locale] ?? '';
    el('display-order').value = source?.displayOrder ?? 0;
    el('icon-ref').value = source?.iconRef ?? '';

    if (isChild && action !== 'archive') {
      const parents = fixedParent ? [fixedParent] : [
        ...snapshot.legacyGroups.map(item => ({ kind: 'legacy', id: item.id })),
        ...snapshot.drafts.filter(item => item.kind === 'group' && !item.archived)
          .map(item => ({ kind: 'draft', id: item.id }))
      ];
      parentSelect.replaceChildren(new Option('Chọn nhóm cha', ''),
        ...parents.map(parent => new Option(parentLabel(parent), parentKey(parent))));
      parentSelect.value = parentKey(currentParent);
      const selected = new Set(record?.templateFieldIds ?? []);
      const fields = new Map(snapshot.profileFields.map(field => [field.id, field]));
      const fieldIds = new Set([...selected, ...fields.keys()]);
      for (const id of fieldIds) {
        const field = fields.get(id);
        const label = document.createElement('label');
        label.className = 'toggle-line';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.value = id;
        input.checked = selected.has(id);
        label.append(input, field ? `${field.label} (${field.type})` : `${id} (Không còn trong registry)`);
        templateFields.append(label);
      }
      if (!fieldIds.size) templateFields.textContent = 'Chưa có trường tùy chỉnh.';
    }
    notice();
    sync();
    el(action === 'archive' ? 'preview' : 'name-vi').focus();
  }

  function renderActions(row, actions) {
    const cell = row.insertCell();
    if (!writable || !actions.length) cell.textContent = '—';
    else for (const [label, action] of actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary-button compact';
      button.dataset.categoryMutation = '';
      button.textContent = label;
      button.addEventListener('click', action);
      cell.append(button, ' ');
    }
  }

  function render() {
    const names = record => Object.keys(locales).map(locale => record.names?.[locale]);
    for (const [section, records] of Object.entries({
      drafts: snapshot?.drafts,
      'legacy-groups': snapshot?.legacyGroups,
      'legacy-subcategories': snapshot?.legacySubcategories
    })) {
      const body = el(`${section}-body`);
      body.replaceChildren();
      el(`${section}-empty`).hidden = !records || records.length > 0;
      for (const record of records ?? []) {
        const metadata = [...names(record), record.displayOrder, record.iconRef];
        if (section === 'drafts') {
          const row = appendRow(body, [kinds[record.kind], record.legacyId, parentLabel(record.parent), ...metadata,
            templateLabels(record.templateFieldIds), record.archived ? 'Đã lưu trữ' : 'Đang quy hoạch']);
          renderActions(row, record.archived ? [] : [
            ['Sửa', () => openDraft('update', record.kind, { record })],
            ['Lưu trữ', () => openDraft('archive', record.kind, { record })]
          ]);
        } else {
          const isGroup = section === 'legacy-groups';
          const kind = isGroup ? 'group' : 'subcategory';
          const values = isGroup ? [record.id, ...metadata, record.childCount] :
            [record.id, parentLabel({ kind: 'legacy', id: record.categoryId }), ...metadata, record.placeCount];
          const existing = snapshot.drafts.find(item => !item.archived && item.kind === kind && item.legacyId === record.id);
          renderActions(appendRow(body, values), existing ?
            [['Sửa đề xuất', () => openDraft('update', kind, { record: existing })]] :
            [['Tạo đề xuất', () => openDraft('create', kind, { legacy: record })]]);
        }
      }
    }
    el('revision').textContent = snapshot ? `Phiên bản quy hoạch ${snapshot.revision}` : '';
  }

  async function fetchSnapshot(signal) {
    const value = await request(`${API}?sourceKey=${encodeURIComponent(SOURCE)}`, { signal });
    if (!isSnapshot(value)) throw new Error('Invalid category planning snapshot');
    return value;
  }

  async function refresh() {
    if (!controller || busy || attempt) return;
    const { signal } = controller;
    busy = true;
    forgetDraft();
    notice('Đang tải quy hoạch danh mục…');
    sync();
    try {
      const value = await fetchSnapshot(signal);
      if (signal.aborted) return;
      snapshot = value;
      blocked = false;
      notice(writable ? '' : 'Phiên hiện tại chỉ có quyền đọc quy hoạch.');
    } catch (error) {
      if (signal.aborted) return;
      blocked = true;
      notice(error.code === 'WP10_DISABLED' ? 'Quy hoạch danh mục chưa được bật.' :
        'Không tải được quy hoạch danh mục. Hãy tải lại để thử tiếp.', true);
    } finally {
      if (!signal.aborted) {
        busy = false;
        render();
        sync();
      }
    }
  }

  function collectChange() {
    const { action, kind, id, legacyId, fixedParent } = editing;
    if (action === 'archive') return { action, id };
    const names = Object.fromEntries(Object.keys(locales).map(locale => {
      const value = el(`name-${locale}`).value;
      return [locale, value.trim() ? value : null];
    }));
    const data = { kind, legacyId, parent: null, names, displayOrder: el('display-order').valueAsNumber,
      iconRef: el('icon-ref').value || null, templateFieldIds: [] };
    if (kind === 'subcategory') {
      const [parentKind, parentId] = parentSelect.value.split(':');
      data.parent = fixedParent ?? { kind: parentKind, id: parentKind === 'legacy' ? Number(parentId) : parentId };
      data.templateFieldIds = [...templateFields.querySelectorAll('input:checked')].map(input => input.value);
    }
    return { action, id, data };
  }

  const post = (step, body, signal) => request(`${API}/${step}`, { method: 'POST', body: JSON.stringify(body), signal });

  function validatePreview(value, { expectedRevision, change }) {
    const before = editing.record;
    const after = change.action === 'archive' ? { ...before, archived: true } :
      { id: change.id, ...change.data, archived: false };
    return stagingOnly(value, 'staging-category-planning-preview') && value.revision === expectedRevision &&
      typeof value.previewSha256 === 'string' && /^[a-f0-9]{64}$/.test(value.previewSha256) &&
      sameRecord(value.change, change) && sameRecord(value.before, before) && sameRecord(value.after, after);
  }

  function renderReview({ before, after }) {
    const body = el('review-body');
    const legacy = editing.legacy;
    const original = legacy ? { ...legacy, kind: editing.kind, id: null, legacyId: legacy.id, parent: editing.fixedParent } : before;
    const archivedLabel = value => value == null ? null : value ? 'Có' : 'Không';
    el('review-before').textContent = legacy ? 'Nguồn legacy' : 'Bản nháp hiện tại';
    body.replaceChildren();
    for (const [label, read] of [
      ['ID bản nháp', record => record.id], ['Loại', record => kinds[record.kind]], ['ID legacy', record => record.legacyId],
      ['Nhóm cha', record => parentLabel(record.parent)],
      ...Object.entries(locales).map(([locale, label]) => [label, record => record.names?.[locale]]),
      ['Thứ tự hiển thị', record => record.displayOrder], ['Đường dẫn biểu tượng', record => record.iconRef],
      ['Trường của mẫu', record => templateLabels(record.templateFieldIds)], ['Đã lưu trữ', record => archivedLabel(record.archived)]
    ]) appendRow(body, [label, original && read(original), read(after)]);
  }

  function rejection(error, fallback) {
    if (error.status === 409 && error.code === 'WP10_REVISION_CONFLICT') {
      blocked = true;
      notice('Quy hoạch đã thay đổi. Tải lại để xem phiên bản mới.', true);
    } else if (error.status === 403) {
      writable = false;
      render();
      notice('Phiên hiện tại không có quyền chỉnh sửa quy hoạch danh mục.', true);
    } else {
      const described = (error.status === 409 || error.status === 400) &&
        error.message && error.message !== `Request failed (${error.status})`;
      notice(described ? error.message : fallback, true);
    }
  }

  async function preview(event) {
    event.preventDefault();
    if (!controller || !snapshot || !editing || !writable || busy || blocked || attempt) return;
    reviewed = null;
    const change = collectChange();
    if (change.data && (!change.data.names.vi || !isRelativeIcon(change.data.iconRef))) {
      notice('Nhập tên tiếng Việt và dùng đường dẫn tương đối cho biểu tượng.', true);
      sync();
      return;
    }
    const { signal } = controller;
    const submitted = { expectedRevision: snapshot.revision, change };
    busy = true;
    notice('Đang kiểm tra đề xuất…');
    sync();
    try {
      const value = await post('preview', submitted, signal);
      if (signal.aborted) return;
      if (!validatePreview(value, submitted)) throw new Error('Invalid category planning preview');
      reviewed = value;
      renderReview(value);
      notice('Kiểm tra nội dung xem trước rồi xác nhận áp dụng.');
    } catch (error) {
      if (!signal.aborted) rejection(error, 'Không thể tạo bản xem trước. Kiểm tra thông tin và thử lại.');
    } finally {
      if (!signal.aborted) {
        busy = false;
        sync();
      }
    }
  }

  async function apply() {
    if (!controller || !reviewed || !writable || busy || blocked) return;
    const { signal } = controller;
    const { revision, change, previewSha256, after } = reviewed;
    attempt ??= { expectedRevision: revision, change, previewSha256, idempotencyKey: uuid() };
    const containsReviewed = value => value.drafts.some(item => sameRecord(item, after));
    busy = true;
    notice('Đang áp dụng thay đổi…');
    sync();
    try {
      const acknowledgment = await post('apply', attempt, signal);
      if (signal.aborted) return;
      if (!isSnapshot(acknowledgment) || acknowledgment.revision !== revision + 1 || !containsReviewed(acknowledgment)) {
        throw new Error('Invalid category planning acknowledgment');
      }
      attempt = null;
      blocked = true;
      const value = await fetchSnapshot(signal);
      if (signal.aborted) return;
      if (value.revision < acknowledgment.revision || (value.revision === acknowledgment.revision && !containsReviewed(value))) {
        throw new Error('Invalid category planning readback');
      }
      snapshot = value;
      blocked = false;
      forgetDraft();
      render();
      notice('Đã áp dụng và đọc lại quy hoạch.');
    } catch (error) {
      if (signal.aborted) return;
      if (!attempt) {
        forgetDraft();
        notice('Đã nhận xác nhận lưu nhưng chưa đọc lại được. Tải lại trước khi chỉnh sửa tiếp.', true);
      } else if (error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
        attempt = null;
        reviewed = null;
        rejection(error, 'Yêu cầu chỉnh sửa quy hoạch danh mục bị từ chối.');
      } else {
        notice('Chưa rõ kết quả áp dụng. Thử lại thao tác để gửi lại cùng yêu cầu.', true);
      }
    } finally {
      if (!signal.aborted) {
        busy = false;
        sync();
      }
    }
  }

  function invalidate() {
    if (!controller) return;
    controller.abort();
    controller = null;
    writable = false;
    snapshot = null;
    attempt = null;
    busy = false;
    blocked = false;
    forgetDraft();
    render();
    notice();
    sync();
  }

  el('refresh').addEventListener('click', refresh);
  el('new-group').addEventListener('click', () => openDraft('create', 'group'));
  el('new-subcategory').addEventListener('click', () => openDraft('create', 'subcategory'));
  el('cancel').addEventListener('click', () => {
    forgetDraft();
    if (!blocked) notice();
    sync();
  });
  el('apply').addEventListener('click', apply);
  el('retry').addEventListener('click', apply);
  form.addEventListener('submit', preview);
  form.addEventListener('input', () => {
    if (busy || blocked || attempt) return;
    reviewed = null;
    notice();
    sync();
  });

  return {
    open({ canWrite }) {
      if (controller) return;
      controller = new AbortController();
      writable = canWrite;
      return refresh();
    },
    invalidate,
    isApplying: () => Boolean(attempt) || (busy && Boolean(reviewed))
  };
}
