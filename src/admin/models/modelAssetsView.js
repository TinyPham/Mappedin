import {fetchValidatedModelAsset, renderModelAssetPreview} from './modelAssetPreview.js';
import {applyStagingPublication,previewStagingPublication,readStagingPublication} from './stagingPublicationClient.js';

const makeId = () => crypto.randomUUID();
const option = (value, title) => new Option(title, value);
const maxBytes = 8 * 1024 * 1024;
const digest = /^[a-f0-9]{64}$/;
const leaseIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const validPinnedAssets = assets => Array.isArray(assets) && assets.length <= 100 && assets.every(item =>
  item && /^[0-9a-f]{8}-[0-9a-f-]{27,}$/.test(item.assetId) &&
  Number.isInteger(item.revision) && item.revision >= 1 && item.revision <= 100 &&
  /^[a-f0-9]{64}$/.test(item.sha256) && ['glb', 'gltf'].includes(item.format) &&
  Number.isInteger(item.sizeBytes) && item.sizeBytes > 0 && item.sizeBytes <= maxBytes);

async function encodeModel(file) {
  if (!file || !/\.(glb|gltf)$/i.test(file.name) || !file.size || file.size > maxBytes) {
    throw Error('Hãy chọn tệp GLB/glTF có dung lượng tối đa 8 MiB.');
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const chunks = [];
  for (let index = 0; index < bytes.length; index += 32768) {
    chunks.push(String.fromCharCode(...bytes.subarray(index, index + 32768)));
  }
  const mime = file.name.toLowerCase().endsWith('.glb') ? 'model/gltf-binary' : 'model/gltf+json';
  return `data:${mime};base64,${btoa(chunks.join(''))}`;
}

export function createModelAssetsView({request, apiBaseUrl}) {
  const el = name => document.getElementById(`model-assets-${name}`);
  let controller;
  let registry;
  let history = [];
  let writable = false;
  let busy = false;
  let retryUpload;
  let retryReview;
  let previewController;
  let releasePreview;
  let publication;
  let selectedPublication;
  let reviewedPublication;
  let retentionGraph;
  let retentionError = '';
  let lease;
  let leaseAttempt;
  let leaseTimer;

  const currentAsset = () => registry?.assets.find(item => item.assetId === el('select').value) ?? null;
  const selectedRevision = () => history.find(item => String(item.revision) === el('history').value) ?? null;
  const downloadUrl = selected => `${apiBaseUrl}/admin/model-assets/${encodeURIComponent(selected.assetId)}/revisions/${selected.revision}/download`;

  function retentionStatus(selected) {
    if (retentionError) return `Không thể xác minh tham chiếu asset (${retentionError}). Không cho phép dọn dẹp.`;
    if (!retentionGraph) return '';
    const {assets, counts, coverage} = retentionGraph;
    const node = assets.find(item => item.kind === 'model' && item.assetId === selected?.assetId &&
      item.revision === selected?.revision && item.sha256 === selected?.sha256);
    const selectedStatus = !selected ? 'Chọn phiên bản để xem tham chiếu.' :
      node?.retention === 'required' ? `Phiên bản r${selected.revision} đang được tham chiếu, cần giữ.` :
      `Phiên bản r${selected.revision} chưa xác định đủ tham chiếu để dọn dẹp.`;
    const leaseSummary = Number.isSafeInteger(counts.activeLeases) ? `Có ${counts.activeLeases} lease nội bộ còn hiệu lực. ` : '';
    return `${counts.requiredAssets}/${counts.assets} phiên bản tài nguyên cần lưu giữ trong ${counts.publications} bản phát hành. ` + leaseSummary +
      `${selectedStatus} Chưa bao phủ ${coverage.unresolved.join(', ')}. Không cho phép xóa asset.`;
  }

  function verifyRetentionGraph(value) {
    if (value?.mode !== 'staging-asset-retention-preview' || value.readOnly !== true ||
      value.deletionAllowed !== false || value.publicRuntimeAllowed !== false ||
      value.coverage?.publications !== 'complete' || value.coverage?.inventory !== 'bounded-complete' ||
      !Array.isArray(value.coverage.unresolved) ||
      !Array.isArray(value.assets) || !Array.isArray(value.templates) ||
      !Array.isArray(value.publications) || !Array.isArray(value.edges) ||
      !Number.isSafeInteger(value.currentRevision) ||
      (publication && value.currentRevision !== publication.revision)) throw Error('Dữ liệu kiểm tra không hợp lệ');
    const counts = value.counts;
    if (!counts || counts.assets !== value.assets.length || counts.templates !== value.templates.length ||
      counts.publications !== value.publications.length || counts.edges !== value.edges.length ||
      counts.requiredAssets !== value.assets.filter(item => item.retention === 'required').length ||
      value.assets.some(item => item.eligibleForDeletion !== false ||
        !['required','undetermined'].includes(item.retention) || !['model','image'].includes(item.kind) ||
        !Number.isSafeInteger(item.revision) || item.revision < 1 ||
        !/^[a-f0-9]{64}$/.test(item.sha256) || typeof item.assetId !== 'string')) {
      throw Error('Kết quả retention không nhất quán');
    }
    if (value.coverage.activeStagingPublicationLeases !== undefined && (
      value.coverage.activeStagingPublicationLeases !== 'bounded-complete' ||
      !Number.isFinite(Date.parse(value.leaseAsOfUtc)) || !Array.isArray(value.leases) ||
      counts.activeLeases !== value.leases.length || value.leases.some(item =>
        !leaseIdPattern.test(item.leaseId) || !Number.isFinite(Date.parse(item.expiresAtUtc)) ||
        Date.parse(item.expiresAtUtc) <= Date.parse(value.leaseAsOfUtc) ||
        !value.edges.some(edge => edge.from === `lease:${item.leaseId}` && edge.to === `publication:${item.publicationRevision}` &&
          edge.relation === 'leases-publication') ||
        !value.publications.some(entry => entry.revision === item.publicationRevision && entry.manifestSha256 === item.manifestSha256))
    )) throw Error('Dữ liệu lease nội bộ không nhất quán');
    return value;
  }

  function stopPreview() {
    previewController?.abort();
    previewController = undefined;
    releasePreview?.();
    releasePreview = undefined;
    el('preview-frame').replaceChildren();
    el('preview-frame').hidden = true;
    el('preview-status').textContent = '';
  }

  function sync() {
    const selected = selectedRevision();
    const editing = writable && !busy && !!registry;
    for (const id of ['upload-new', 'upload-revision', 'approve', 'reject', 'label', 'license', 'note']) {
      el(id).disabled = !editing;
    }
    el('upload-revision').disabled ||= !currentAsset();
    el('approve').disabled ||= !selected || selected.status !== 'quarantined' || selected.report.status !== 'checked';
    el('reject').disabled ||= !selected || selected.status !== 'quarantined';
    el('select').disabled = busy || !registry;
    el('history').disabled = busy || !history.length;
    el('refresh').disabled = busy;
    el('retention-check').disabled = busy || !registry;
    el('retention-status').textContent = retentionStatus(selected);
    const leaseButton = el('retention-lease');
    leaseButton.disabled = !editing || !selectedPublication?.revision || !digest.test(selectedPublication.manifestSha256);
    leaseButton.textContent = lease?.status === 'active' || leaseAttempt?.body.expectedLeaseRevision
      ? 'Gia hạn lease 5 phút · nội bộ' : 'Giữ publication 5 phút · nội bộ';
    const link = el('download');
    link.hidden = !selected || selected.status === 'rejected';
    if (!link.hidden) link.href = downloadUrl(selected);
    else link.removeAttribute('href');
    el('preview').disabled = !selected || selected.status === 'rejected' ||
      selected.report?.status !== 'checked' || busy;
    const pinned = selectedPublication?.manifest.assets.some(item => selected && item.assetId === selected.assetId &&
      item.revision === selected.revision && item.sha256 === selected.sha256);
    const currentPinned = publication?.manifest.assets.some(item => selected && item.assetId === selected.assetId &&
      item.revision === selected.revision && item.sha256 === selected.sha256);
    el('publication-history').disabled = busy || !publication?.revision;
    el('preview-published').disabled = busy || !pinned || !selectedPublication?.revision;
    const publishedDownload = el('download-published');
    publishedDownload.hidden = !pinned || !selectedPublication?.revision || busy;
    if (publishedDownload.hidden) publishedDownload.removeAttribute('href');
    else publishedDownload.href = `${apiBaseUrl}/admin/staging-publications/versions/${selectedPublication.revision}` +
      `/assets/${encodeURIComponent(selected.assetId)}/revisions/${selected.revision}/download`;
    const publicationAsset = el('publication-assets');
    publicationAsset.disabled = busy || !selectedPublication?.manifest?.assets?.length;
    const pinnedValue = pinned ? `${selected.assetId}:${selected.revision}` : '';
    if (publicationAsset.value !== pinnedValue) publicationAsset.value = pinnedValue;
    el('publish-preview').disabled = !editing || !publication || !selected || selected.status !== 'ready' || currentPinned;
    el('publish-apply').disabled = !editing || !reviewedPublication ||
      reviewedPublication.assetId !== selected?.assetId ||
      reviewedPublication.assetRevision !== selected?.revision ||
      reviewedPublication.sha256 !== selected?.sha256;
    el('summary').textContent = selected ?
      `${selected.label} · ${selected.format.toUpperCase()} · ${(selected.sizeBytes / 1024).toFixed(1)} KiB · ${selected.status} · kiểm định ${selected.report.status} · SHA-256 ${selected.sha256}` :
      'Chọn asset và phiên bản để xem kết quả kiểm định, duyệt và tải file.';
  }

  function invalidate() {
    stopPreview();
    controller?.abort();
    controller = undefined;
    registry = undefined;
    history = [];
    busy = false;
    retryUpload = undefined;
    retryReview = undefined;
    publication = undefined;
    selectedPublication = undefined;
    reviewedPublication = undefined;
    retentionGraph = undefined;
    retentionError = '';
    clearLease();
    el('publish-status').textContent = '';
    el('select').replaceChildren();
    el('history').replaceChildren();
    el('publication-history').replaceChildren();
    el('publication-assets').replaceChildren();
    el('summary').textContent = '';
    el('message').textContent = '';
    sync();
  }

  function showPinnedAssets() {
    const assets = selectedPublication?.manifest?.assets ?? [];
    const items = assets.map(item => {
      const stored = registry?.assets.find(asset => asset.assetId === item.assetId);
      return option(`${item.assetId}:${item.revision}`,
        `${stored?.label ?? item.assetId} · r${item.revision} · ${item.format.toUpperCase()}`);
    });
    el('publication-assets').replaceChildren(option('', assets.length ? 'Chọn asset đã ghim' : 'Chưa có asset đã publish'), ...items);
    sync();
  }

  function showPublication(current) {
    if (!validPinnedAssets(current?.manifest?.assets)) throw Error('Danh sách tài nguyên phát hành không hợp lệ');
    publication = current;
    retentionGraph = undefined;
    retentionError = '';
    clearLease();
    selectedPublication = current;
    const versions = [current.revision, ...(current.history ?? [])
      .map(item => item.revision)
      .filter(number => Number.isInteger(number) && number > 0 && number < current.revision)];
    el('publication-history').replaceChildren(...[...new Set(versions)].map(number =>
      option(String(number), `Bản phát hành r${number}${number === current.revision ? ' · hiện tại' : ''}`)));
    el('publication-history').value = String(current.revision);
    showPinnedAssets();
  }

  async function selectPublication() {
    stopPreview();
    clearLease();
    selectedPublication = undefined;
    showPinnedAssets();
    if (!controller || !publication) { sync(); return; }
    const revision = Number(el('publication-history').value);
    if (revision === publication.revision) {
      selectedPublication = publication;
      showPinnedAssets();
      return;
    }
    const expected = publication.history?.find(item => item.revision === revision);
    if (!expected || !/^[a-f0-9]{64}$/.test(expected.manifestSha256)) {
      el('publish-status').textContent = 'Phiên bản publication được chọn không hợp lệ.';
      sync();
      return;
    }
    busy = true;
    sync();
    const {signal} = controller;
    try {
      const saved = await request(`/admin/staging-publications/versions/${revision}`, {signal});
      if (signal.aborted || el('publication-history').value !== String(revision)) return;
      if (saved?.mode !== 'staging-publications' || saved.publicRuntimeAllowed !== false ||
        saved.revision !== revision || saved.manifestSha256 !== expected.manifestSha256 ||
        !validPinnedAssets(saved.manifest?.assets)) throw Error('Invalid historical publication');
      selectedPublication = saved;
      showPinnedAssets();
      el('publish-status').textContent = `Đang xem bản phát hành nội bộ r${revision} · SHA-256 ${saved.manifestSha256}.`;
    } catch (error) {
      if (!signal.aborted) el('publish-status').textContent = `Không tải được publication r${revision} (${error.message}).`;
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  }

  async function selectAsset(id, preferredRevision) {
    stopPreview();
    reviewedPublication = undefined;
    history = [];
    el('history').replaceChildren();
    const asset = currentAsset();
    if (!asset || asset.assetId !== id || !controller) { sync(); return; }
    el('label').value = asset.label;
    el('license').value = asset.licenseNote;
    busy = true;
    sync();
    const {signal} = controller;
    try {
      const result = await request(`/admin/model-assets/${encodeURIComponent(id)}`, {signal});
      if (signal.aborted || el('select').value !== id) return;
      if (result?.mode !== 'staging-model-assets' || result.publicRuntimeAllowed !== false ||
        !Array.isArray(result.revisions)) throw Error('Invalid history');
      history = result.revisions;
      el('history').replaceChildren(...history.map(row => option(String(row.revision), `r${row.revision} · ${row.status} · ${row.sha256.slice(0, 12)}`)));
      el('history').value = String(preferredRevision ?? history[0]?.revision ?? '');
    } catch (error) {
      if (!signal.aborted) el('message').textContent = `Không tải được lịch sử asset (${error.message}).`;
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  }

  async function open({writable: canWrite}, preferredAsset = null, preferredRevision = null) {
    invalidate();
    writable = canWrite;
    controller = new AbortController();
    const {signal} = controller;
    busy = true;
    sync();
    try {
      const result = await request('/admin/model-assets', {signal});
      if (signal.aborted) return;
      if (result?.mode !== 'staging-model-assets' || result.publicRuntimeAllowed !== false ||
        !Array.isArray(result.assets)) throw Error('Invalid model asset registry');
      registry = result;
      try {
        showPublication(await readStagingPublication(request, signal));
        el('publish-status').textContent = `Bản phát hành nội bộ hiện tại · r${publication.revision}.`;
      } catch {
        publication = undefined;
        selectedPublication = undefined;
        el('publish-status').textContent = 'Chưa tải được danh mục phát hành nội bộ.';
      }
      el('select').replaceChildren(option('', 'Chọn asset'), ...result.assets.map(row =>
        option(row.assetId, `${row.label} · r${row.revision} · ${row.status}`)));
      const id = result.assets.some(row => row.assetId === preferredAsset) ? preferredAsset : result.assets[0]?.assetId;
      el('select').value = id ?? '';
      el('message').textContent = `${result.assets.length} tài nguyên model trong thư viện.`;
      busy = false;
      if (id) await selectAsset(id, preferredRevision);
    } catch (error) {
      if (!signal.aborted) el('message').textContent = `Không tải được model trong thư viện (${error.message}).`;
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  }

  async function preview(publishedOnly = false) {
    const selected = selectedRevision();
    if (!controller || !selected || busy || selected.status === 'rejected' || selected.report?.status !== 'checked') return;
    const pinned = selectedPublication?.manifest.assets.find(item => item.assetId === selected.assetId &&
      item.revision === selected.revision && item.sha256 === selected.sha256);
    if (publishedOnly && (!pinned || !selectedPublication?.revision)) return;
    stopPreview();
    const active = new AbortController();
    previewController = active;
    const {signal} = active;
    const frame = el('preview-frame');
    el('preview-status').textContent = 'Đang xác minh file và tải khung xem 3D…';
    try {
      const path = publishedOnly
        ? `${apiBaseUrl}/admin/staging-publications/versions/${selectedPublication.revision}/assets/${encodeURIComponent(pinned.assetId)}/revisions/${pinned.revision}/download`
        : downloadUrl(selected);
      const bytes = await fetchValidatedModelAsset({path, format:publishedOnly ? pinned.format : selected.format,
        sha256:publishedOnly ? pinned.sha256 : selected.sha256, signal});
      if (signal.aborted) return;
      frame.hidden = false;
      const release = await renderModelAssetPreview(frame, bytes, publishedOnly ? pinned.format : selected.format, signal);
      if (signal.aborted) { release(); return; }
      releasePreview = release;
      el('preview-status').textContent = `${publishedOnly ? `Bản phát hành r${selectedPublication.revision} · ` : ''}Xem 3D phiên bản r${selected.revision} · SHA-256 hợp lệ. Kéo để xoay, cuộn để thu phóng.`;
    } catch (error) {
      if (!signal.aborted) {
        stopPreview();
        el('preview-status').textContent = `Không thể xem 3D (${error.message}).`;
      }
    }
  }

  async function upload(newAsset) {
    if (!writable || busy || !registry || !controller) return;
    const file = document.getElementById('model-file-check-input').files?.[0];
    const label = el('label').value.trim();
    const licenseNote = el('license').value.trim();
    if (!label || !licenseNote) { el('message').textContent = 'Nhập tên asset và thông tin bản quyền / nguồn.'; return; }
    const original = currentAsset();
    if (!newAsset && !original) return;
    busy = true;
    sync();
    const {signal} = controller;
    try {
      const candidate = {assetId: newAsset ? null : original.assetId,
        expectedRevision: newAsset ? 0 : original.revision,
        label, licenseNote, originalFilename: file?.name, file: await encodeModel(file), idempotencyKey: makeId()};
      // Repeat the exact body on a network error so an already committed upload
      // is replayed by the staging API instead of creating another revision.
      const sameRequest = retryUpload && JSON.stringify({...retryUpload, idempotencyKey: null}) ===
        JSON.stringify({...candidate, idempotencyKey: null});
      const body = sameRequest ? retryUpload : candidate;
      retryUpload = body;
      const result = await request('/admin/model-assets/upload', {method:'POST', body:JSON.stringify(body), signal});
      if (signal.aborted || !result?.assetId || !result?.revision || result.publicRuntimeAllowed !== false) {
        if (!signal.aborted) throw Error('Invalid upload result');
        return;
      }
      await open({writable}, result.assetId, result.revision);
      el('message').textContent = `Đã lưu r${result.revision} · ${result.report.status}. Duyệt sau khi kiểm tra báo cáo.`;
    } catch (error) {
      if (!signal.aborted) el('message').textContent = `Tải lên thất bại (${error.message}). Bấm tải lên lần nữa để gửi lại đúng yêu cầu.`;
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  }

  async function previewPublication() {
    const selected = selectedRevision();
    if (!publication || !selected || selected.status !== 'ready' || !writable || busy || !controller) return;
    reviewedPublication = undefined;
    busy = true;
    sync();
    const {signal} = controller;
    try {
      const command = {action:'publish-asset', expectedRevision:publication.revision,
        assetId:selected.assetId, assetRevision:selected.revision, sha256:selected.sha256};
      reviewedPublication = await previewStagingPublication(request, command, signal);
      if (!signal.aborted) el('publish-status').textContent = `Đã kiểm tra bản publish · ${reviewedPublication.manifest.assets.length} phiên bản asset · SHA-256 ${reviewedPublication.manifestSha256}.`;
    } catch (error) {
      if (!signal.aborted) el('publish-status').textContent = `Không xem trước được bản publish (${error.message}).`;
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  }

  async function applyPublication() {
    if (!reviewedPublication || busy || !controller || !writable) return;
    busy = true;
    sync();
    const {signal} = controller;
    try {
      const saved = await applyStagingPublication(request, reviewedPublication, signal);
      if (signal.aborted) return;
      showPublication(await readStagingPublication(request, signal));
      reviewedPublication = undefined;
      el('publish-status').textContent = `Đã phát hành model nội bộ r${saved.revision} · SHA-256 ${saved.manifestSha256}.`;
    } catch (error) {
      if (!signal.aborted) el('publish-status').textContent = `Publish chưa được xác nhận (${error.message}). Có thể bấm lại để gửi cùng request ID.`;
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  }

  async function inspectRetention() {
    if (!controller || busy || !registry) return;
    const {signal} = controller;
    retentionGraph = undefined;
    retentionError = '';
    busy = true;
    el('retention-status').textContent = 'Đang kiểm tra quan hệ tham chiếu của các phiên bản asset…';
    el('retention-check').disabled = true;
    el('retention-lease').disabled = true;
    try {
      const result = await request('/admin/staging-publications/asset-retention-preview', {signal});
      if (!signal.aborted) retentionGraph = verifyRetentionGraph(result);
    } catch (error) {
      if (!signal.aborted) retentionError = error.message;
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  }

  function clearLease() {
    clearTimeout(leaseTimer);
    lease = undefined;
    leaseAttempt = undefined;
    el('lease-status').textContent = '';
  }

  async function saveLease() {
    if (!controller || busy || !writable || !selectedPublication?.revision || !digest.test(selectedPublication.manifestSha256)) return;
    const {signal} = controller;
    const {revision,manifestSha256} = selectedPublication;
    if (!leaseAttempt) {
      const path = '/admin/staging-publications/retention-leases';
      const body = {publicationRevision:revision,manifestSha256,ttlSeconds:300,idempotencyKey:makeId()};
      leaseAttempt = lease?.status === 'active'
        ? {path:`${path}/${encodeURIComponent(lease.leaseId)}/renew`,body:{...body,expectedLeaseRevision:lease.leaseRevision}}
        : {path,body};
    }
    const attempt = leaseAttempt;
    busy = true;
    sync();
    try {
      const result = await request(attempt.path,{method:'POST',signal,body:JSON.stringify(attempt.body)});
      if (signal.aborted) return;
      const remaining = Date.parse(result?.expiresAtUtc) - Date.parse(result?.asOfUtc);
      if (result?.mode !== 'staging-publication-retention-lease' || result.publicRuntimeAllowed !== false ||
        result.publicationRevision !== revision || result.manifestSha256 !== manifestSha256 ||
        !leaseIdPattern.test(result.leaseId) || (attempt.body.expectedLeaseRevision && result.leaseId !== lease?.leaseId) ||
        result.appliedLeaseRevision !== (attempt.body.expectedLeaseRevision ?? 0) + 1 ||
        !Number.isSafeInteger(result.leaseRevision) || result.leaseRevision < result.appliedLeaseRevision ||
        !Number.isFinite(remaining) || remaining > 900000 || result.status !== (remaining > 0 ? 'active' : 'expired')) {
        throw Error('Dữ liệu lease không khớp publication');
      }
      clearLease();
      lease = result;
      retentionGraph = undefined;
      if (lease.status === 'active') {
        el('lease-status').textContent = `Lease phiên bản ${lease.leaseRevision} giữ publication r${revision} đến ${lease.expiresAtUtc} (UTC).`;
        leaseTimer = setTimeout(() => {
          lease.status = 'expired';
          el('lease-status').textContent = `Lease của publication r${revision} đã hết hạn.`;
          sync();
        },remaining);
      } else el('lease-status').textContent = `Lease của publication r${revision} đã hết hạn.`;
    } catch (error) {
      if (signal.aborted) return;
      const definitive = Number.isInteger(error.status) && error.status < 500;
      if (definitive) clearLease();
      el('lease-status').textContent = `Chưa xác nhận được lease (${error.message}).${definitive?'':' Bấm lại để gửi cùng request ID.'}`;
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  }

  async function review(decision) {
    const selected = selectedRevision();
    if (!writable || busy || !selected || selected.status !== 'quarantined' || !controller) return;
    const note = el('note').value.trim();
    if (!note) { el('message').textContent = 'Cần ghi lý do duyệt hoặc từ chối.'; return; }
    busy = true;
    sync();
    const {signal} = controller;
    try {
      const candidate = {decision, note, expectedSha256:selected.sha256, idempotencyKey:makeId()};
      const target = `${selected.assetId}/${selected.revision}`;
      const sameRequest = retryReview?.target === target &&
        retryReview.body.decision === decision && retryReview.body.note === note &&
        retryReview.body.expectedSha256 === selected.sha256;
      const body = sameRequest ? retryReview.body : candidate;
      retryReview = {target, body};
      const result = await request(`/admin/model-assets/${selected.assetId}/revisions/${selected.revision}/review`, {
        method:'POST', signal, body:JSON.stringify(body)
      });
      if (signal.aborted || result?.review?.decision !== decision) {
        if (!signal.aborted) throw Error('Invalid review result');
        return;
      }
      await open({writable}, selected.assetId, selected.revision);
      el('message').textContent = `Đã ${decision === 'approve' ? 'duyệt' : 'từ chối'} phiên bản r${selected.revision}.`;
    } catch (error) {
      if (!signal.aborted) el('message').textContent = `Không thể duyệt (${error.message}). Bấm lại để gửi đúng yêu cầu.`;
    } finally {
      if (!signal.aborted) { busy = false; sync(); }
    }
  }

  el('refresh').addEventListener('click', () => void open({writable}, currentAsset()?.assetId));
  el('select').addEventListener('change', () => void selectAsset(el('select').value));
  el('history').addEventListener('change', () => { stopPreview(); sync(); });
  el('publication-history').addEventListener('change', () => void selectPublication());
  el('publication-assets').addEventListener('change', () => {
    const requested = el('publication-assets').value;
    const pinned = selectedPublication?.manifest?.assets.find(item =>
      `${item.assetId}:${item.revision}` === requested);
    if (!pinned || !registry?.assets.some(asset => asset.assetId === pinned.assetId)) {
      sync();
      return;
    }
    el('select').value = pinned.assetId;
    void selectAsset(pinned.assetId, pinned.revision);
  });
  el('preview').addEventListener('click', () => void preview());
  el('preview-published').addEventListener('click', () => void preview(true));
  el('upload-new').addEventListener('click', () => void upload(true));
  el('upload-revision').addEventListener('click', () => void upload(false));
  el('approve').addEventListener('click', () => void review('approve'));
  el('reject').addEventListener('click', () => void review('reject'));
  el('publish-preview').addEventListener('click', () => void previewPublication());
  el('publish-apply').addEventListener('click', () => void applyPublication());
  el('retention-check').addEventListener('click', () => void inspectRetention());
  el('retention-lease').addEventListener('click', () => void saveLease());
  return {open, invalidate};
}
