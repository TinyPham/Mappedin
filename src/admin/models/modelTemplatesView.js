import {fetchValidatedModelAsset, renderModelAssetPreview} from './modelAssetPreview.js';
import {applyStagingPublication, previewStagingPublication, readStagingPublication} from './stagingPublicationClient.js';

const mode = 'staging-model-templates';
const uuid = () => crypto.randomUUID();
const digest = /^[a-f0-9]{64}$/;
const publicationsPath = '/admin/staging-publications/versions';
const sameAsset = (left, right) => !!left && !!right && left.assetId === right.assetId &&
  left.revision === right.revision && left.sha256 === right.sha256;

function modelDownloadUrl(path) {
  // Follow the portal's API origin in both its local and hosted modes.
  const { hostname, origin } = window.location;
  const local = hostname === 'localhost' || hostname === '127.0.0.1' || /^(192\.168\.|10\.|172\.)/.test(hostname);
  return `${local ? `http://${hostname}:3002` : origin}/api${path}`;
}

function option(value, label) {
  return new Option(label, value);
}

function labelVersion(version) {
  return `v${version.version} · ${version.name} · ${version.createdBy} · ${version.createdAt}`;
}

export function createModelTemplatesView({ request }) {
  const el = name => document.getElementById(`model-templates-${name}`);
  const form = el('form');
  let controller;
  let registry;
  let selected;
  let versions = [];
  let proposal;
  let preview;
  let pendingApply;
  let publication;
  let reviewedPublication;
  let selectedPublication;
  let publishedController;
  let writable = false;
  let busy = false;

  const validEnvelope = response => response?.mode === mode && response.publicRuntimeAllowed === false &&
    response.publishAllowed === false;
  const current = () => registry?.templates.find(item => item.templateId === selected) ?? null;
  const expectedVersion = () => current()?.version ?? 0;
  const selectedPublished = () => {
    const template = current();
    return !!template && !!publication?.manifest?.templates?.some(item =>
      item.templateId === template.templateId && item.version === template.version &&
      item.templateSha256 === template.versionSha256);
  };
  const assetPublished = () => {
    const model = current()?.modelAsset;
    return !!model && !!publication?.manifest?.assets?.some(item =>
      item.assetId === model.assetId && item.revision === model.revision && item.sha256 === model.sha256);
  };
  const publishedRef = () => selectedPublication?.manifest.templates?.find(item =>
    item.templateId === el('publication-templates').value);

  function sync() {
    form.dataset.scopeAction = current() ? 'edit' : 'create';
    el('apply').dataset.scopeAction = proposal?.expectedVersion > 0 ? 'edit' : proposal ? 'create' : '';
    el('refresh').disabled = busy;
    el('new').disabled = busy || !writable || !registry;
    el('select').disabled = busy || !registry;
    for (const field of form.querySelectorAll('input, select, button')) field.disabled = busy || !writable || !registry;
    el('apply').disabled = busy || !writable || !preview;
    el('history').disabled = busy || !writable || !versions.some(value => value.version < expectedVersion());
    el('restore').disabled = el('history').disabled;
    const template = current();
    const canPublish = writable && !busy && !!publication && !!template?.modelAsset &&
      /^[a-f\d]{64}$/.test(template.versionSha256 ?? '') && assetPublished();
    el('publish-preview').disabled = !canPublish || selectedPublished();
    el('publish-apply').disabled = !canPublish || !reviewedPublication ||
      reviewedPublication.templateId !== template.templateId ||
      reviewedPublication.templateVersion !== template.version ||
      reviewedPublication.templateSha256 !== template.versionSha256;
    el('publication-history').disabled = !el('publication-history').options.length;
    el('publication-templates').disabled = !selectedPublication?.manifest.templates?.length;
    el('read-published').disabled = !publishedRef();
  }

  function clearPreview() {
    proposal = undefined;
    preview = undefined;
    pendingApply = undefined;
    el('result').hidden = true;
    el('comparison').textContent = '';
    el('references').textContent = '';
    el('digest').textContent = '';
    sync();
  }

  function invalidate() {
    controller?.abort();
    controller = undefined;
    registry = undefined;
    selected = undefined;
    versions = [];
    publication = undefined;
    reviewedPublication = undefined;
    resetPublishedPreview();
    selectedPublication = undefined;
    el('publication-history').replaceChildren();
    el('publication-templates').replaceChildren();
    busy = false;
    clearPreview();
    el('select').replaceChildren();
    el('history').replaceChildren();
    el('message').textContent = '';
    el('current').textContent = '';
    el('publish-status').textContent = '';
    sync();
  }

  function resetPublishedPreview() {
    publishedController?.abort();
    publishedController = undefined;
    el('published-status').textContent = '';
    el('published-summary').textContent = '';
    el('published-summary').hidden = true;
    el('published-frame').replaceChildren();
    el('published-frame').hidden = true;
  }

  function showPublishedTemplates(value) {
    selectedPublication = value;
    const refs = value?.manifest.templates ?? [];
    el('publication-templates').replaceChildren(
      option('', refs.length ? 'Chọn mẫu đã publish' : 'Chưa có mẫu đã publish'),
      ...refs.map(ref => option(ref.templateId, `v${ref.version} · ${ref.templateId}`)));
    sync();
  }

  function setPublication(value) {
    publication = value;
    resetPublishedPreview();
    const head = value?.revision > 0 && digest.test(value.manifestSha256) &&
      Array.isArray(value.manifest.templates) ? value : undefined;
    const history = (Array.isArray(value?.history) ? value.history : []).filter(item =>
      Number.isInteger(item.revision) && item.revision > 0 && item.revision < value.revision && digest.test(item.manifestSha256));
    el('publication-history').replaceChildren(...[
      ...(head ? [option(String(head.revision), `r${head.revision} · hiện tại`)] : []),
      ...history.map(item => option(String(item.revision), `r${item.revision}`))
    ]);
    showPublishedTemplates(head);
  }

  async function selectPublication() {
    resetPublishedPreview();
    const revision = Number(el('publication-history').value);
    if (revision === publication?.revision) {
      showPublishedTemplates(publication);
      return;
    }
    showPublishedTemplates(undefined);
    const expected = publication?.history?.find(item => item.revision === revision);
    if (!expected || !controller) return;
    publishedController = new AbortController();
    const { signal } = publishedController;
    el('published-status').textContent = `Đang tải publication r${revision}…`;
    try {
      const saved = await request(`${publicationsPath}/${revision}`, { signal });
      if (signal.aborted) return;
      if (saved?.mode !== 'staging-publications' || saved.publicRuntimeAllowed !== false ||
          saved.revision !== revision || saved.manifestSha256 !== expected.manifestSha256 ||
          !Array.isArray(saved.manifest?.templates) || !Array.isArray(saved.manifest.assets)) {
        throw Error('Manifest không khớp bản publication');
      }
      showPublishedTemplates(saved);
      el('published-status').textContent = '';
    } catch (error) {
      if (!signal.aborted) el('published-status').textContent = `Không tải được publication r${revision} (${error.message}).`;
    }
  }

  async function readPublished() {
    const ref = publishedRef();
    if (!controller || !ref) return;
    const { revision, manifestSha256, manifest } = selectedPublication;
    const asset = manifest.assets.find(item => sameAsset(item, ref.modelAsset));
    resetPublishedPreview();
    publishedController = new AbortController();
    const { signal } = publishedController;
    const frame = el('published-frame');
    const status = el('published-status');
    status.textContent = `Đang xác minh mẫu tại publication r${revision}…`;
    try {
      const versionPath = `${publicationsPath}/${revision}`;
      const saved = await request(`${versionPath}/templates/${encodeURIComponent(ref.templateId)}`, { signal });
      if (signal.aborted) return;
      const template = saved?.template;
      if (saved?.mode !== 'staging-published-template' || saved.publicRuntimeAllowed !== false ||
          saved.publicationRevision !== revision || saved.manifestSha256 !== manifestSha256 ||
          !digest.test(ref.templateSha256) || saved.templateSha256 !== ref.templateSha256 ||
          template?.templateId !== ref.templateId || template.version !== ref.version ||
          !sameAsset(template.modelAsset, asset) || !sameAsset(saved.modelAsset, asset) ||
          saved.modelAsset.format !== asset.format || saved.modelAsset.sizeBytes !== asset.sizeBytes) {
        throw Error('Mẫu hoặc asset không khớp manifest');
      }
      const path = modelDownloadUrl(`${versionPath}/assets/${encodeURIComponent(asset.assetId)}/revisions/${asset.revision}/download`);
      const bytes = await fetchValidatedModelAsset({ path, format: asset.format, sha256: asset.sha256, signal });
      if (signal.aborted) return;
      if (bytes.byteLength !== asset.sizeBytes) throw Error('Dung lượng model không khớp manifest');
      frame.hidden = false;
      const release = await renderModelAssetPreview(frame, bytes, asset.format, signal);
      if (signal.aborted) { release(); return; }
      const summary = el('published-summary');
      summary.textContent = `${template.name} · ${template.group} · ${template.unit} · Trục ${template.upAxis} · ` +
        `Tỷ lệ ${template.defaultScale.join(' × ')} · ${asset.format.toUpperCase()} r${asset.revision} · ` +
        `SHA-256 mẫu ${saved.templateSha256}`;
      summary.hidden = false;
      status.textContent = `Đã xác minh bản phát hành nội bộ r${revision} · mẫu v${template.version}.`;
    } catch (error) {
      if (!signal.aborted) {
        resetPublishedPreview();
        status.textContent = `Không xác minh được mẫu đã publish (${error.message}).`;
      }
    }
  }

  function fillFields(template) {
    el('name').value = template?.name ?? '';
    el('group').value = template?.group ?? '';
    el('unit').value = template?.unit ?? 'm';
    el('up-axis').value = template?.upAxis ?? 'Z';
    for (const [index, axis] of ['x', 'y', 'z'].entries()) el(`scale-${axis}`).value = template?.defaultScale?.[index] ?? 1;
    el('legacy').value = String(template?.legacyAvailableModelsId ?? '');
    el('thumbnail').value = template?.thumbnail ? `${template.thumbnail.assetId}|${template.thumbnail.revision}` : '';
    el('model-asset').value = template?.modelAsset ? `${template.modelAsset.assetId}|${template.modelAsset.revision}` : '';
    const ids = new Set(template?.subCategoryIds ?? []);
    for (const item of el('subcategories').options) item.selected = ids.has(Number(item.value));
    el('note').value = '';
    el('current').textContent = template ? `Mẫu ${template.templateId} · phiên bản ${template.version}` :
      `Mẫu mới ${selected} · chưa có phiên bản`;
  }

  async function selectTemplate(templateId) {
    clearPreview();
    reviewedPublication = undefined;
    selected = templateId;
    const template = current();
    versions = [];
    fillFields(template);
    el('history').replaceChildren(option('', 'Không có phiên bản trước'));
    sync();
    if (!template) return;
    const { signal } = controller;
    busy = true;
    sync();
    try {
      const history = await request(`/admin/model-templates/${encodeURIComponent(templateId)}`, { signal });
      if (signal.aborted || selected !== templateId) return;
      if (!validEnvelope(history) || !Array.isArray(history.versions)) throw Error('Invalid history');
      versions = history.versions;
      el('history').replaceChildren(option('', 'Chọn phiên bản trước'), ...versions
        .filter(item => item.version < expectedVersion()).map(item => option(String(item.version), labelVersion(item))));
    } catch {
      if (!signal.aborted) el('message').textContent = 'Không tải được lịch sử mẫu.';
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  }

  function fillOptions() {
    const { options } = registry;
    el('select').replaceChildren(option('', 'Chọn mẫu'), ...registry.templates.map(item =>
      option(item.templateId, `${item.name} (v${item.version})`)));
    el('subcategories').replaceChildren(...options.subCategories.map(item =>
      option(String(item.id), `${item.name} (ID ${item.id} · nhóm ${item.categoryId})`)));
    el('legacy').replaceChildren(option('', 'Không liên kết'), ...options.legacyModels.map(item =>
      option(String(item.id), `${item.name} (#${item.id})`)));
    el('thumbnail').replaceChildren(option('', 'Không chọn'), ...options.thumbnails.map(item =>
      option(`${item.assetId}|${item.revision}`, `${item.label} · r${item.revision} · ${item.sha256.slice(0, 12)}`)));
    el('model-asset').replaceChildren(option('', 'Không chọn'), ...options.modelAssets.map(item =>
      option(`${item.assetId}|${item.revision}`, `${item.label} · r${item.revision} · ${item.format.toUpperCase()}`)));
  }

  async function open({ writable: canWrite }, preferred = null) {
    invalidate();
    writable = canWrite;
    controller = new AbortController();
    const { signal } = controller;
    busy = true;
    sync();
    try {
      const [draft, published] = await Promise.allSettled([
        request('/admin/model-templates', { signal }), readStagingPublication(request, signal)
      ]);
      if (signal.aborted) return;
      if (published.status === 'fulfilled') {
        setPublication(published.value);
        el('publish-status').textContent = `Manifest nội bộ hiện tại r${publication.revision}. Chỉ publish mẫu có GLB/glTF đã ghim.`;
      } else {
        el('publish-status').textContent = 'Chưa tải được manifest nội bộ. Tải lại để kiểm tra khả năng publish.';
      }
      if (draft.status === 'rejected') throw draft.reason;
      const response = draft.value;
      if (!validEnvelope(response) || !Array.isArray(response.templates) || !response.options ||
        !['subCategories', 'legacyModels', 'thumbnails', 'modelAssets'].every(key => Array.isArray(response.options[key]))) {
        throw Error('Invalid model template registry');
      }
      registry = response;
      fillOptions();
      el('message').textContent = writable
        ? `${response.templates.length} mẫu trong thư viện. Chọn mẫu để cập nhật hoặc tạo mẫu mới.`
        : 'Chỉ tài khoản admin database được chỉnh sửa mẫu.';
      busy = false;
      const templateId = response.templates.some(item => item.templateId === preferred)
        ? preferred : response.templates[0]?.templateId;
      if (templateId) {
        el('select').value = templateId;
        await selectTemplate(templateId);
      } else {
        selected = uuid();
        fillFields(null);
      }
    } catch (error) {
      if (!signal.aborted) el('message').textContent = `Không tải được thư viện mẫu (${error?.message ?? 'lỗi kết nối'}).`;
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  }

  function readProposal() {
    const thumbValue = el('thumbnail').value;
    const thumbnail = thumbValue ? registry.options.thumbnails.find(item =>
      `${item.assetId}|${item.revision}` === thumbValue) : null;
    if (thumbValue && !thumbnail) throw Error('Thumbnail không còn trong danh sách được duyệt.');
    const modelValue = el('model-asset').value;
    const modelAsset = modelValue ? registry.options.modelAssets.find(item =>
      `${item.assetId}|${item.revision}` === modelValue) : null;
    if (modelValue && !modelAsset) throw Error('Model GLB/glTF chưa được duyệt.');
    return {
      templateId: selected, expectedVersion: expectedVersion(),
      change: {
        kind: 'upsert', name: el('name').value.trim(), group: el('group').value.trim(),
        unit: el('unit').value, upAxis: el('up-axis').value,
        defaultScale: ['x', 'y', 'z'].map(axis => Number(el(`scale-${axis}`).value)),
        legacyAvailableModelsId: el('legacy').value ? Number(el('legacy').value) : null,
        subCategoryIds: Array.from(el('subcategories').selectedOptions, item => Number(item.value)),
        thumbnail: thumbnail ? {assetId: thumbnail.assetId, revision: thumbnail.revision, sha256: thumbnail.sha256} : null,
        modelAsset: modelAsset ? {assetId: modelAsset.assetId, revision: modelAsset.revision, sha256: modelAsset.sha256} : null,
        note: el('note').value.trim()
      }
    };
  }

  async function review(input) {
    if (!registry || !writable || busy || !controller) return;
    clearPreview();
    busy = true;
    sync();
    const { signal } = controller;
    try {
      const result = await request('/admin/model-templates/preview', {
        method: 'POST', body: JSON.stringify(input), signal
      });
      if (signal.aborted) return;
      if (result?.mode !== 'staging-model-templates-preview' || result.publicRuntimeAllowed !== false ||
        result.publishAllowed !== false || !/^[a-f\d]{64}$/i.test(result.previewSha256) ||
        result.candidate?.templateId !== selected || result.expectedVersion !== expectedVersion()) throw Error('Invalid preview');
      proposal = input;
      preview = result;
      el('comparison').textContent = `${result.before ? `Trước v${result.before.version} · ${result.before.name}` : 'Chưa có mẫu'} → ` +
        `Sau v${result.candidate.version} · ${result.candidate.name}` +
        (result.candidate.restoredFromVersion ? ` · khôi phục từ v${result.candidate.restoredFromVersion}` : '');
      el('references').textContent = `Danh mục con ${result.references.subCategories.map(item => item.name).join(', ') || 'không có'} · ` +
        `model ${result.references.legacyModel?.name ?? 'không liên kết'} · ` +
        `thumbnail ${result.references.thumbnail?.label ?? 'không có'} · ` +
        `GLB/glTF ${result.references.modelAsset?.label ?? 'không liên kết'}`;
      el('digest').textContent = result.previewSha256;
      el('result').hidden = false;
      el('message').textContent = 'Đã kiểm tra phiên bản và tham chiếu. Có thể lưu bản đã xem trước.';
    } catch (error) {
      if (!signal.aborted) {
        el('message').textContent = `Không tạo được bản xem trước (${error?.message ?? 'lỗi kết nối'}). Tải lại nếu có thay đổi đồng thời.`;
      }
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  }

  form.addEventListener('input', clearPreview);
  form.addEventListener('change', clearPreview);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!form.reportValidity() || !selected) return;
    try { void review(readProposal()); }
    catch (error) { el('message').textContent = error.message; }
  });
  el('restore').addEventListener('click', () => {
    if (!current() || !el('history').value || !el('note').value.trim()) {
      el('message').textContent = 'Chọn phiên bản trước và nhập ghi chú để khôi phục.';
      return;
    }
    void review({ templateId: selected, expectedVersion: expectedVersion(), change: {
      kind: 'restore', version: Number(el('history').value), note: el('note').value.trim()
    } });
  });
  el('apply').addEventListener('click', async () => {
    if (!preview || !proposal || busy || !controller) return;
    const { signal } = controller;
    const original = proposal;
    const sha = preview.previewSha256;
    // Reuse the reviewed request ID when the server commits but its response is lost.
    pendingApply ??= { ...original, previewSha256: sha, idempotencyKey: uuid() };
    busy = true;
    sync();
    try {
      const saved = await request('/admin/model-templates/apply', {
        method: 'POST', body: JSON.stringify(pendingApply), signal
      });
      if (signal.aborted) return;
      if (!validEnvelope(saved) || saved.version?.templateId !== selected) throw Error('Invalid save result');
      el('message').textContent = `Đã lưu phiên bản ${saved.version.version}.`;
      const id = selected;
      await open({ writable }, id);
      if (registry && selected === id && current()?.version === saved.version.version) {
        el('message').textContent = `Đã lưu phiên bản ${saved.version.version}.`;
      }
    } catch (error) {
      if (!signal.aborted) {
        el('message').textContent = `Không nhận được kết quả lưu mẫu (${error?.message ?? 'lỗi kết nối'}). Bấm Lưu lại để gửi đúng yêu cầu hoặc tải lại để kiểm tra phiên bản.`;
      }
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  });
  el('publish-preview').addEventListener('click', async () => {
    const template = current();
    if (!writable || busy || !controller || !publication || !template?.modelAsset ||
        !assetPublished() || selectedPublished() || !/^[a-f\d]{64}$/.test(template.versionSha256 ?? '')) return;
    reviewedPublication = undefined;
    busy = true;
    sync();
    const { signal } = controller;
    try {
      const command = { action: 'publish-template', expectedRevision: publication.revision,
        templateId: template.templateId, templateVersion: template.version,
        templateSha256: template.versionSha256 };
      reviewedPublication = await previewStagingPublication(request, command, signal);
      if (!signal.aborted) el('publish-status').textContent =
        `Đã xem trước publish mẫu v${template.version} cho kênh nội bộ · SHA-256 ${reviewedPublication.manifestSha256}.`;
    } catch (error) {
      if (!signal.aborted) el('publish-status').textContent = `Không xem trước được publish mẫu (${error.message}).`;
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  });
  el('publish-apply').addEventListener('click', async () => {
    if (!writable || busy || !controller || !reviewedPublication) return;
    busy = true;
    sync();
    const { signal } = controller;
    try {
      const saved = await applyStagingPublication(request, reviewedPublication, signal);
      if (signal.aborted) return;
      const updated = await readStagingPublication(request, signal);
      if (signal.aborted) return;
      setPublication(updated);
      reviewedPublication = undefined;
      if (!signal.aborted) el('publish-status').textContent =
        `Đã phát hành mẫu nội bộ r${saved.revision} · SHA-256 ${saved.manifestSha256}.`;
    } catch (error) {
      if (!signal.aborted) el('publish-status').textContent =
        `Publish chưa được xác nhận (${error.message}). Có thể bấm lại để gửi cùng request ID.`;
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  });
  el('new').addEventListener('click', () => {
    if (!registry || busy) return;
    selected = uuid();
    versions = [];
    reviewedPublication = undefined;
    el('select').value = '';
    el('history').replaceChildren(option('', 'Không có phiên bản trước'));
    clearPreview();
    fillFields(null);
    sync();
  });
  el('select').addEventListener('change', () => {
    if (el('select').value) void selectTemplate(el('select').value);
  });
  el('publication-history').addEventListener('change', () => void selectPublication());
  el('publication-templates').addEventListener('change', () => { resetPublishedPreview(); sync(); });
  el('read-published').addEventListener('click', () => void readPublished());
  el('refresh').addEventListener('click', () => void open({ writable }, selected));
  return { open, invalidate };
}
