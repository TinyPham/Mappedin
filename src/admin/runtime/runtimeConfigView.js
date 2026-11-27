import {applyStagingPublication,previewStagingPublication,readStagingPublication} from '../models/stagingPublicationClient.js';

const scopes = { site: 'Toàn site', kiosk: 'Kiosk' };
const fields = { theme: 'Giao diện', locale: 'Ngôn ngữ' };
const sources = { bootstrap: 'Mặc định ứng dụng', site: 'Toàn site', kiosk: 'Kiosk' };
const hierarchyScopes = { building: 'buildings', floor: 'floors', category: 'categories', place: 'places', kiosk: 'kiosks' };
const savedScopes = { floor: 'floors', category: 'categories', place: 'places', kiosk: 'kiosks' };
const savedScopeLabels = { floors: 'Tầng', categories: 'Danh mục', places: 'Place', kiosks: 'Kiosk' };
const labels = { classic: 'Classic', honeycrisp: 'Honeycrisp', nightblue: 'Night Blue', beachplease: 'Beach Please',
  freshmint: 'Fresh Mint', starlight: 'Starlight', vn: 'Tiếng Việt', en: 'English', zh: '中文', ja: '日本語', ko: '한국어' };

function addRow(body, values) {
  const row = body.insertRow();
  for (const value of values) row.insertCell().textContent = value;
}

export function createRuntimeConfigView({ request }) {
  const el = name => document.getElementById(`runtime-config-${name}`);
  const form = el('form');
  const hierarchyForm = el('hierarchy-form');
  const scopeEdits = new Map(Object.values(savedScopes).map(scope => [scope, new Map()]));
  let controller;
  let description;
  let draft;
  let reviewed;
  let canPreview = false;
  let pending = false;
  let publication;
  let reviewedPublication;
  const choices = (field, info) => info.capabilities[`${field}s`];
  const safeMode = value => value?.schemaVersion === 1 && value.publicRuntimeAllowed === false;

  function sync() {
    for (const field of form.querySelectorAll('select, button')) field.disabled = !description || !canPreview || pending;
    for (const field of hierarchyForm?.querySelectorAll('input, select, button') ?? []) {
      field.disabled = !description || !canPreview || pending;
    }
    el('save').disabled = !canPreview || pending || !reviewed;
    el('restore').disabled = !canPreview || pending || !draft || draft.revision === 0;
    el('history').disabled = el('restore').disabled;
    el('refresh').disabled = pending;
    const published = publication?.manifest?.runtime;
    const upToDate = published?.draftRevision === draft?.revision && published?.dataSha256 === draft?.dataSha256;
    el('publish-preview').disabled = pending || !canPreview || !publication || !draft || !draft.dataSha256 || upToDate;
    el('publish-apply').disabled = pending || !canPreview || !reviewedPublication;
    el('read-published').disabled = pending || !publication?.revision;
    el('publication-history').disabled = pending || !canPreview || !publication?.history?.length;
    el('publication-restore-preview').disabled = pending || !canPreview || !publication ||
      !el('publication-history').value;
    el('hierarchy-review-draft').disabled = pending || !canPreview || !draft;
    el('hierarchy-read-published').disabled = pending || !canPreview || !publication?.revision;
  }

  function clearResult() {
    reviewed = undefined;
    el('result').hidden = true;
    el('effective').replaceChildren();
    el('diff').replaceChildren();
    el('scoped-diff-body').replaceChildren();
    el('scoped-diff').hidden = true;
    el('digest').textContent = '';
    sync();
  }

  function invalidate() {
    controller?.abort();
    controller = undefined;
    description = undefined;
    draft = undefined;
    publication = undefined;
    reviewedPublication = undefined;
    pending = false;
    clearResult();
    el('defaults').textContent = '';
    el('saved').textContent = '';
    el('message').textContent = '';
    el('history').replaceChildren();
    el('publication-history').replaceChildren();
    el('publish-status').textContent = '';
    form.reset();
    hierarchyForm?.reset();
    for (const edits of scopeEdits.values()) edits.clear();
    if (hierarchyForm) {
      el('hierarchy-result').hidden = true;
      el('hierarchy-message').textContent = '';
      el('hierarchy-effective').replaceChildren();
      el('hierarchy-digest').textContent = '';
    }
    sync();
  }

  function dataFromForm() {
    const data = { schemaVersion: 1 };
    for (const scope of Object.keys(scopes)) {
      data[scope] = Object.fromEntries(Object.keys(fields).map(field => [field, el(`${scope}-${field}`).value])
        .filter(([, value]) => value !== ''));
    }
    if (draft?.data?.scoped) data.scoped = draft.data.scoped;
    return data;
  }

  function fillForm(data) {
    for (const scope of Object.keys(scopes)) for (const field of Object.keys(fields)) {
      el(`${scope}-${field}`).value = data?.[scope]?.[field] ?? '';
    }
  }

  function showDraft(data) {
    draft = data;
    el('saved').textContent = `Bản nháp đang lưu · revision ${draft.revision} · ${draft.history.length} thay đổi đã ghi nhận.`;
    el('history').replaceChildren(new Option('Chọn revision trước', ''),
      ...(draft.revision > 0 ? [new Option('r0 · Cấu hình kế thừa mặc định', '0')] : []),
      ...draft.history.filter(entry => entry.revision < draft.revision).map(entry =>
        new Option(`r${entry.revision} · ${entry.actor} · ${entry.createdAt}`, String(entry.revision))));
    fillForm(draft.data);
    clearResult();
  }

  async function open({ writable }) {
    invalidate();
    canPreview = writable;
    controller = new AbortController();
    const { signal } = controller;
    pending = true;
    sync();
    try {
      const info = await request('/admin/runtime-config', { signal });
      if (signal.aborted) return;
      if (!safeMode(info) || Object.keys(fields).some(field => !Array.isArray(choices(field, info)) ||
        !choices(field, info).includes(info.defaults[field]))) throw new Error('Unexpected runtime config');
      for (const scope of Object.keys(scopes)) for (const field of Object.keys(fields)) {
        el(`${scope}-${field}`).replaceChildren(new Option('Kế thừa', ''), ...choices(field, info)
          .map(value => new Option(labels[value] ?? value, value)));
      }
      if (hierarchyForm) for (const scope of Object.keys(hierarchyScopes)) for (const field of Object.keys(fields)) {
        el(`hierarchy-${scope}-${field}`).replaceChildren(new Option('Kế thừa', ''), ...choices(field, info)
          .map(value => new Option(labels[value] ?? value, value)));
      }
      description = info;
      el('defaults').textContent = `Mặc định ứng dụng · ${labels[info.defaults.theme]} · ${labels[info.defaults.locale]}`;
      el('message').textContent = canPreview ? '' : 'Cần tài khoản admin trong database để xem trước.';
      try {
        const stored = await request('/admin/runtime-config/draft', { signal });
        if (signal.aborted) return;
        if (!safeMode(stored) || !Number.isInteger(stored.revision) || !Array.isArray(stored.history) ||
          stored.data?.schemaVersion !== 1) throw new Error('Unexpected draft');
        showDraft(stored);
      } catch {
        if (!signal.aborted) el('saved').textContent = 'Chưa tải được lịch sử bản nháp. Có thể xem trước tạm thời.';
      }
      try {
        const current = await readStagingPublication(request, signal);
        if (signal.aborted) return;
        publication = current;
        el('publication-history').replaceChildren(new Option('Chọn bản phát hành cũ', ''),
          ...publication.history.filter(item => item.revision < publication.revision)
            .map(item => new Option(`r${item.revision} · ${item.createdAt}`, String(item.revision))));
        el('publish-status').textContent = `Bản phát hành nội bộ r${publication.revision} · SHA-256 ${publication.manifestSha256}`;
      } catch {
        if (signal.aborted) return;
        publication = undefined;
        el('publish-status').textContent = 'Chưa tải được danh mục phát hành nội bộ.';
      }
    } catch {
      if (!signal.aborted) el('message').textContent = 'Không tải được cấu hình xem trước.';
    } finally {
      if (!signal.aborted) { pending = false; sync(); }
    }
  }

  function renderPreview(value) {
    const format = ({ value, source }) => `${labels[value] ?? value} · ${sources[source] ?? source}`;
    for (const scope of Object.keys(scopes)) {
      const config = value.result.effective[scope];
      addRow(el('effective'), [scopes[scope], format(config.theme), format(config.locale)]);
    }
    for (const row of value.result.diff) addRow(el('diff'), [scopes[row.scope], fields[row.field], format(row.from), format(row.to)]);
    const label = setting => setting === null ? 'Kế thừa' : labels[setting] ?? setting;
    for (const row of value.result.scopedDiff ?? []) {
      addRow(el('scoped-diff-body'), [savedScopeLabels[row.scope], row.id, fields[row.field], label(row.from), label(row.to)]);
    }
    el('scoped-diff').hidden = !value.result.scopedDiff?.length;
    el('diff-empty').hidden = Boolean(value.result.diff.length);
    el('digest').textContent = value.digest;
    el('result').hidden = false;
  }

  function scopeId(scope) {
    const id = el(`hierarchy-${scope}-id`).value.trim();
    if (scope === 'kiosk') return id.toUpperCase();
    return scope === 'floor' || scope === 'place' ? id.toLowerCase() : id;
  }

  function scopeSelection(scope) {
    return Object.fromEntries(Object.keys(fields).map(field =>
      [field, el(`hierarchy-${scope}-${field}`).value]).filter(([, value]) => value !== ''));
  }

  function clearHierarchyResult() {
    el('hierarchy-result').hidden = true;
    el('hierarchy-message').textContent = '';
  }

  function renderHierarchy(output) {
    if (!safeMode(output) || !output.result?.effective || !Array.isArray(output.result?.trace) ||
        !Array.isArray(output.result.diff) || !/^[0-9a-f]{64}$/.test(output.digest)) {
      throw Error('Unexpected hierarchy preview');
    }
    el('hierarchy-effective').replaceChildren();
    for (const field of Object.keys(fields)) {
      const resolved = output.result.effective[field];
      if (!resolved || typeof resolved.value !== 'string' || typeof resolved.source !== 'string') {
        throw Error('Unexpected resolved setting');
      }
      addRow(el('hierarchy-effective'), [fields[field], labels[resolved.value] ?? resolved.value,
        sources[resolved.source] ?? resolved.source]);
    }
    el('hierarchy-digest').textContent = output.digest;
    el('hierarchy-result').hidden = false;
  }

  for (const [scope, map] of Object.entries(savedScopes)) {
    const edits = scopeEdits.get(map);
    el(`hierarchy-${scope}-id`).addEventListener('input', () => {
      const id = scopeId(scope);
      const overrides = edits.get(id) ?? draft?.data?.scoped?.[map]?.[id];
      for (const field of Object.keys(fields)) el(`hierarchy-${scope}-${field}`).value = overrides?.[field] ?? '';
    });
    for (const field of Object.keys(fields)) el(`hierarchy-${scope}-${field}`).addEventListener('change', () => {
      const id = scopeId(scope);
      if (!id) return;
      const overrides = scopeSelection(scope);
      const saved = draft?.data?.scoped?.[map]?.[id];
      if (Object.keys(fields).some(key => overrides[key] !== saved?.[key])) edits.set(id, overrides);
      else edits.delete(id);
    });
  }
  hierarchyForm?.addEventListener('input', () => {
    clearHierarchyResult();
    if (reviewed) { clearResult(); el('message').textContent = ''; }
  });

  el('hierarchy-review-draft').addEventListener('click', () => {
    if (!draft || pending) return;
    clearHierarchyResult();
    clearResult();
    const data = dataFromForm();
    const scoped = { ...data.scoped };
    for (const [scope, map] of Object.entries(savedScopes)) {
      if (!scopeId(scope) && Object.keys(scopeSelection(scope)).length) {
        el('hierarchy-message').textContent = `Nhập ID cho cấp ${savedScopeLabels[map]}.`;
        return;
      }
    }
    if (!hasScopeEdits()) {
      el('hierarchy-message').textContent = 'Chọn thay đổi cho một ID tầng, danh mục, Place hoặc kiosk.';
      return;
    }
    for (const [map, edits] of scopeEdits) {
      if (!edits.size) continue;
      const entries = new Map(Object.entries(scoped[map] ?? {}));
      for (const [id, overrides] of edits) {
        if (Object.keys(overrides).length) entries.set(id, overrides);
        else entries.delete(id);
      }
      if (entries.size) scoped[map] = Object.fromEntries(entries);
      else delete scoped[map];
    }
    data.scoped = scoped;
    void review({ expectedRevision: draft.revision, data });
  });

  function hasScopeEdits() {
    return [...scopeEdits.values()].some(edits => edits.size > 0);
  }

  hierarchyForm?.addEventListener('submit', async event => {
    event.preventDefault();
    if (!description || !controller || !canPreview || pending) return;
    const { signal } = controller;
    const context = {};
    const overrides = Object.fromEntries(Object.values(hierarchyScopes).map(key => [key, {}]));
    for (const [scope, map] of Object.entries(hierarchyScopes)) {
      const id = el(`hierarchy-${scope}-id`).value.trim();
      const selection = scopeSelection(scope);
      if (!id && Object.keys(selection).length) {
        el('hierarchy-message').textContent = `Nhập ID của ${scope} trước khi chọn override.`;
        el('hierarchy-result').hidden = true;
        return;
      }
      if (id) {
        context[`${scope}Id`] = id;
        overrides[map] = { [id]: selection };
      }
    }
    el('hierarchy-result').hidden = true;
    el('hierarchy-message').textContent = 'Đang xem trước kế thừa…';
    pending = true;
    sync();
    try {
      const output = await request('/admin/runtime-config/hierarchy/preview', {
        method: 'POST', signal,
        body: JSON.stringify({ schemaVersion: 1, base: dataFromForm(), context, overrides })
      });
      if (signal.aborted) return;
      renderHierarchy(output);
      el('hierarchy-message').textContent = `Đã tính ${output.result.trace.length} cấp kế thừa và ${output.result.diff.length} thay đổi.`;
    } catch (error) {
      if (!signal.aborted) el('hierarchy-message').textContent = `Không xem trước được kế thừa (${error?.message ?? 'lỗi kết nối'}).`;
    } finally {
      if (!signal.aborted) { pending = false; sync(); }
    }
  });

  function selectedPublication() {
    const historicalRevision = el('publication-history').value;
    const historical = historicalRevision
      ? publication.history.find(entry => entry.revision === Number(historicalRevision)) : null;
    if (historicalRevision && !historical) return;
    return { historical, revision: historical?.revision ?? publication.revision,
      expectedManifestSha256: historical?.manifestSha256 ?? publication.manifestSha256 };
  }

  el('hierarchy-read-published').addEventListener('click', async () => {
    if (!controller || !canPreview || !publication?.revision || pending) return;
    const picked = selectedPublication();
    if (!picked) return;
    const { revision, expectedManifestSha256 } = picked;
    const { signal } = controller;
    const context = Object.fromEntries(Object.keys(hierarchyScopes).map(scope => [
      `${scope}Id`, el(`hierarchy-${scope}-id`).value.trim()
    ]).filter(([, id]) => id));
    clearHierarchyResult();
    pending = true;
    sync();
    try {
      const output = await request('/admin/runtime-config/hierarchy/published-preview', {
        method: 'POST', signal, body: JSON.stringify({ publicationRevision: revision,
          manifestSha256: expectedManifestSha256, context })
      });
      if (signal.aborted) return;
      if (output?.publicationRevision !== revision || output.manifestSha256 !== expectedManifestSha256 ||
          output.mode !== 'staging-published-runtime-hierarchy') throw Error('Unexpected published runtime hierarchy');
      renderHierarchy(output);
      el('hierarchy-message').textContent = `Cấu hình đã phát hành nội bộ r${revision} · draft r${output.runtimeDraftRevision}.`;
    } catch (error) {
      if (!signal.aborted) el('hierarchy-message').textContent = `Không xác minh được kế thừa đã publish (${error.message}).`;
    } finally {
      if (!signal.aborted) { pending = false; sync(); }
    }
  });

  async function readPublished() {
    if (!controller || !publication?.revision || pending) return;
    const {signal} = controller;
    const picked = selectedPublication();
    if (!picked) return;
    const { historical, revision, expectedManifestSha256 } = picked;
    pending = true;
    sync();
    try {
      const published = await request(`/admin/staging-publications/versions/${revision}/runtime`, {signal});
      if (signal.aborted) return;
      if (published?.mode !== 'staging-published-runtime' || !safeMode(published) ||
        published.publicationRevision !== revision ||
        published.manifestSha256 !== expectedManifestSha256 ||
        (!historical && published.runtimeDraftRevision !== publication.manifest.runtime.draftRevision) ||
        (!historical && published.dataSha256 !== publication.manifest.runtime.dataSha256) ||
        !/^[a-f0-9]{64}$/.test(published.digest) ||
        !published.result?.effective?.site || !published.result?.effective?.kiosk ||
        !Array.isArray(published.result.diff)) throw Error('Unexpected published runtime snapshot');
      clearResult();
      renderPreview(published);
      el('message').textContent = `Cấu hình đã phát hành nội bộ r${revision} · draft r${published.runtimeDraftRevision} · SHA-256 ${published.dataSha256}.`;
    } catch (error) {
      if (!signal.aborted) el('message').textContent = `Không xác minh được runtime đã publish (${error.message}).`;
    } finally {
      if (!signal.aborted) { pending = false; sync(); }
    }
  }

  async function previewPublication(command) {
    if (!controller || pending || !canPreview || !publication) return;
    const {signal} = controller;
    reviewedPublication = undefined;
    pending = true;
    sync();
    try {
      reviewedPublication = await previewStagingPublication(request,
        {expectedRevision:publication.revision,...command}, signal);
      if (!signal.aborted) el('publish-status').textContent = `Đã xem trước publication · ${reviewedPublication.manifest.assets.length} phiên bản asset · SHA-256 ${reviewedPublication.manifestSha256}.`;
    } catch (error) {
      if (!signal.aborted) el('publish-status').textContent = `Không xem trước được bản publish (${error.message}).`;
    } finally {
      if (!signal.aborted) { pending = false; sync(); }
    }
  }

  async function applyPublication() {
    if (!reviewedPublication || pending || !controller || !canPreview) return;
    const {signal} = controller;
    pending = true;
    sync();
    try {
      const saved = await applyStagingPublication(request, reviewedPublication, signal);
      if (signal.aborted) return;
      publication = await readStagingPublication(request, signal);
      reviewedPublication = undefined;
      el('publication-history').replaceChildren(new Option('Chọn bản phát hành cũ', ''),
        ...publication.history.filter(item=>item.revision < publication.revision)
          .map(item=>new Option(`r${item.revision} · ${item.createdAt}`, String(item.revision))));
      el('publish-status').textContent = `Đã phát hành nội bộ r${saved.revision} · SHA-256 ${saved.manifestSha256}.`;
    } catch (error) {
      if (!signal.aborted) el('publish-status').textContent = `Publish chưa được xác nhận (${error.message}). Có thể bấm lại với cùng request ID.`;
    } finally {
      if (!signal.aborted) { pending = false; sync(); }
    }
  }

  el('publish-preview').addEventListener('click', () => {
    if (draft?.dataSha256) void previewPublication({action:'publish-runtime',
      runtimeDraftRevision:draft.revision,runtimeSha256:draft.dataSha256});
  });
  el('publication-restore-preview').addEventListener('click', () => {
    if (el('publication-history').value) void previewPublication({action:'restore',
      restoreRevision:Number(el('publication-history').value)});
  });
  el('publication-history').addEventListener('change', () => {
    reviewedPublication = undefined;
    clearHierarchyResult();
    sync();
  });
  el('publish-apply').addEventListener('click', () => void applyPublication());
  el('read-published').addEventListener('click', () => void readPublished());

  async function review(proposal) {
    if (!description || !controller || pending || !canPreview) return;
    const { signal } = controller;
    clearResult();
    pending = true;
    sync();
    el('message').textContent = 'Đang kiểm tra cấu hình…';
    try {
      // A restore must preview the selected stored revision, never the current form.
      // The transient endpoint remains a fallback for staging without the draft schema.
      const value = draft
        ? await request('/admin/runtime-config/draft/preview', {
          method: 'POST', body: JSON.stringify(proposal), signal
        })
        : await request('/admin/runtime-config/preview', {
          method: 'POST', body: JSON.stringify(proposal.data), signal
        });
      if (signal.aborted) return;
      if (!safeMode(value) || !/^[a-f\d]{64}$/.test(value.digest) || !Array.isArray(value.result?.diff)) {
        throw new Error('Unexpected preview');
      }
      if (draft && value.expectedRevision !== draft.revision) throw new Error('Unexpected draft revision');
      renderPreview(value);
      if (draft) {
        reviewed = { proposal, digest: value.digest, idempotencyKey: crypto.randomUUID() };
        el('message').textContent = 'Bản nháp đã được kiểm tra theo revision đang lưu. Có thể lưu.';
      } else {
        el('message').textContent = 'Xem trước tạm thời thành công. Chưa tải được bản nháp để lưu.';
      }
    } catch (error) {
      if (!signal.aborted) {
        clearResult();
        el('message').textContent = `Không xác minh được cấu hình xem trước (${error?.message ?? 'lỗi kết nối'}). Tải lại revision nếu có thay đổi đồng thời.`;
      }
    } finally {
      if (!signal.aborted) { pending = false; sync(); }
    }
  }

  el('refresh').addEventListener('click', () => open({ writable: canPreview }));
  form.addEventListener('input', () => { clearResult(); clearHierarchyResult(); el('message').textContent = ''; });
  form.addEventListener('reset', () => {
    clearResult();
    el('message').textContent = '';
    queueMicrotask(() => fillForm(draft?.data));
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (hasScopeEdits()) {
      el('message').textContent = 'Có thay đổi theo ID chưa được xem trước. Dùng nút Xem trước sửa bản nháp theo ID.';
      return;
    }
    void review({ expectedRevision: draft?.revision ?? 0, data: dataFromForm() });
  });
  el('restore').addEventListener('click', () => {
    if (!draft || !el('history').value) return;
    void review({ expectedRevision: draft.revision, restoreRevision: Number(el('history').value) });
  });
  el('save').addEventListener('click', async () => {
    if (!reviewed || !draft || pending || !controller) return;
    const { signal } = controller;
    const body = { ...reviewed.proposal, digest: reviewed.digest, idempotencyKey: reviewed.idempotencyKey };
    pending = true;
    sync();
    try {
      const saved = await request('/admin/runtime-config/draft/apply', {
        method: 'POST', body: JSON.stringify(body), signal
      });
      if (signal.aborted) return;
      if (!Number.isInteger(saved?.revision) || saved.revision !== draft.revision + 1) throw new Error('Invalid revision');
      const revision = saved.revision;
      await open({ writable: canPreview });
      if (draft?.revision === revision) el('message').textContent = `Đã lưu bản nháp revision ${revision}.`;
    } catch (error) {
      if (!signal.aborted) {
        el('message').textContent = `Không nhận được kết quả lưu bản nháp (${error?.message ?? 'lỗi kết nối'}). Bấm Lưu lại để gửi đúng yêu cầu hoặc tải lại để kiểm tra revision.`;
      }
    } finally {
      if (!signal.aborted) { pending = false; sync(); }
    }
  });
  return { open, invalidate };
}
