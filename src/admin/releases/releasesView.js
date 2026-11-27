import {createStagingPreviewClient, browserReleaseHash} from './stagingPreviewClient.js';
import {createPlaceChangeReviewView, readLegacyQrDeepLink} from './placeChangeReviewView.js';

const SITE = 'default';
const MODE = 'staging-content-only';
const CHANNELS = new Set(['staging', 'internal-test']);
const channelLabel = channel => channel === 'staging' ? 'Xác minh nội dung' : 'Nội bộ';
const DETAIL_QUERY = 'siteId=default&schemaVersion=2&capability=staging-content-reader-v2';
const isWp08Candidate = target => Object.hasOwn(target?.manifest ?? {}, 'wp08Candidate');

// randomUUID requires a secure context; the builtin browser fixture also runs on HTTP.
function uuid() {
  if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createReleasesView({request}) {
  const el = id => document.getElementById(id);
  const dialog = el('release-review-dialog');
  const previewClient = createStagingPreviewClient({
    fetchActive: channelId => request(`/admin/releases/active?${DETAIL_QUERY}&channelId=${encodeURIComponent(channelId)}`),
    hash: browserReleaseHash
  });
  let active = false, epoch = 0, listSequence = 0, detailSequence = 0;
  let listing = false, detailing = false, mutating = false, available = false;
  let previewBusy = false, previewTimer = null;
  let channel = 'staging', assignment = null, releases = [], detail = null, review = null;
  let placeChangeReviewPanel = null;
  let pendingQr = null;
  let leaseTimer = null;
  // Retain unresolved requests across navigation. An explicit retry replays the exact payload.
  // Logout discards them; no response from an old view/session may update the new view.
  let pendingCreate = null, pendingAction = null;
  const candidateAttempts = new Map();

  const current = token => active && token === epoch;
  const uncertain = error => !error.status || (error.status >= 500 && error.status !== 503);
  const previewValid = target => Date.parse(target?.leaseExpiresAt) > Date.now();
  const usable = target => !isWp08Candidate(target) && target?.liveContext?.compatible === true &&
    target.liveContext.usable === true && previewValid(target);
  function watchPreviewLease(target) {
    clearTimeout(leaseTimer); leaseTimer = null;
    const remaining = Date.parse(target?.leaseExpiresAt) - Date.now();
    if (!Number.isFinite(remaining) || remaining <= 0) return;
    leaseTimer = setTimeout(() => {
      if (!active) return;
      if (detail && !previewValid(detail)) message('release-detail-message', 'Lease xem trước đã hết hạn. Chọn lại bản chụp để tải metadata hiện tại.', true);
      if (review && !review.attempt && !previewValid(review.target)) message('release-review-message', 'Lease xem trước đã hết hạn. Tải lại phiên bản gán và kiểm tra lại trước khi xác nhận.', true);
      updateControls();
    }, Math.min(remaining + 10, 2147483647));
  }
  function pinnedMetadata(data, releaseId, expectedHash) {
    const version=data?.manifest?.manifestSchemaVersion;
    if (data?.releaseId !== releaseId || ![1,2].includes(version)
      || data.manifest.clientCapabilitySet!==`staging-content-reader-v${version}` || data.manifest.mode !== MODE
      || data.manifest.geometryReady !== false || (expectedHash && expectedHash !== data.manifestSha256)) {
      throw new Error('Manifest không khớp bản chụp bất biến; thao tác đã bị khóa.');
    }
    const context = data.liveContext || {};
    return {releaseId: data.releaseId, label: data.label, manifest: data.manifest,
      manifestSha256: data.manifestSha256, counts: data.counts,
      restoredFromReleaseId: data.restoredFromReleaseId, leaseExpiresAt: data.leaseExpiresAt,
      liveContext: {compatible: context.compatible, usable: context.usable,
        sourceAuthorityEpoch: context.sourceAuthorityEpoch, safetyEpoch: context.safetyEpoch,
        restrictionCount: Array.isArray(context.physicalRestrictions) ? context.physicalRestrictions.length : 0}};
  }
  function message(id, value = '', error = false) {
    el(id).textContent = value;
    el(id).classList.toggle('error', error);
  }
  function clearStagingPreview(info = '') {
    clearTimeout(previewTimer); previewTimer = null;
    previewClient.invalidate(); previewBusy = false;
    el('release-preview-content').replaceChildren();
    message('release-preview-message', info);
  }
  function renderStagingPreview() {
    clearTimeout(previewTimer); previewTimer = null;
    const state = previewClient.getState();
    const content = el('release-preview-content'); content.replaceChildren();
    if (!state.releaseId) return;
    row(content, 'Kênh / revision đã kiểm', `${channelLabel(state.channelId)} / ${state.revision}`);
    row(content, 'Release ID đang xem', state.releaseId);
    row(content, 'SHA-256 đã xác minh', state.manifestSha256);
    row(content, 'Hạn lease xem trước', state.leaseExpiresAt);
    row(content, 'Hạn chế vật lý từ phiên đọc hiện tại', state.safety.length);
    row(content, 'WP04 geometry / public runtime', 'CHƯA SẴN SÀNG / CHƯA ĐƯỢC PHÉP');
    row(content, 'Bằng chứng WP04 còn thiếu', state.wp04.blockers.join(', '));
    const valid = state.verifiedForPreview;
    message('release-preview-message', valid
      ? 'Đã chuyển bản chụp xem trước sau hai lần đọc ổn định và kiểm hash. Chưa chuyển bản đồ công cộng.'
      : 'Lease đã hết hạn hoặc lần kiểm gần nhất thất bại. Bản xem trước cũ chỉ để đối chiếu; kiểm tra lại trước khi sử dụng.', !valid);
    if (valid) {
      previewTimer = setTimeout(() => {if (active) renderStagingPreview();},
        Math.min(Math.max(1,Date.parse(state.leaseExpiresAt)-Date.now()+10),2147483647));
    }
  }
  async function adoptStagingPreview() {
    if (!active || !available || previewBusy || !assignment?.activeReleaseId || mutating || dialog.open) return;
    const token=epoch, requestedChannel=channel;
    previewBusy=true;
    message('release-preview-message','Đang đối chiếu hai phiên đọc bản xem trước, hash, lease và lớp an toàn…');
    updateControls();
    try {
      const result=await previewClient.adopt(requestedChannel);
      if (!current(token) || requestedChannel!==channel || result.status==='superseded') return;
      const state=previewClient.getState();
      if (assignment?.revision!==state.revision || assignment.activeReleaseId!==state.releaseId) {
        // Both active reads may be consistent while the earlier list is stale.
        // Do not expose a newly adopted preview until its pointer matches the list.
        clearStagingPreview('Con trỏ kênh đã đổi; đang tải lại danh sách trước khi kiểm thử lại.');
        await refresh();
        if (current(token) && requestedChannel===channel)
          message('release-preview-message', 'Con trỏ kênh đã đổi. Danh sách đã được yêu cầu tải lại; hãy kiểm thử bản xem trước lần nữa.', true);
        return;
      }
      renderStagingPreview();
    } catch(error) {
      if (!current(token) || requestedChannel!==channel) return;
      renderStagingPreview();
      message('release-preview-message', `Không thể chuyển bản xem trước: ${error.message}. Bản cũ đã giữ lại, ngừng xem trước cho đến khi kiểm lại.`, true);
    } finally {
      if (current(token)) {previewBusy=false; updateControls();}
    }
  }
  function failure(error) {
    return error.status === 503
      ? 'Chức năng phát hành chưa được bật trên cơ sở dữ liệu hiện tại. Hãy tải lại khi môi trường sẵn sàng.'
      : error.message || 'Không tải được dữ liệu phát hành. Vui lòng thử lại.';
  }
  function countsText(counts = {}) {
    return `${counts.places ?? '—'} Place · ${counts.floors ?? '—'} tầng · ${counts.categories ?? '—'} danh mục`;
  }
  function row(container, label, value) {
    const wrapper = document.createElement('div');
    const term = document.createElement('dt'); term.textContent = label;
    const description = document.createElement('dd');
    description.textContent = value === null || value === undefined || value === '' ? '—' : String(value);
    wrapper.append(term, description); container.appendChild(wrapper);
    return description;
  }
  function updateControls() {
    const busy = listing || detailing || mutating || previewBusy;
    const locked = !active || !available || busy || dialog.open;
    el('section-releases').setAttribute('aria-busy', String(active && busy));
    el('release-channel').disabled = !active || busy || dialog.open;
    el('release-refresh').disabled = !active || busy || dialog.open;
    el('release-read-active').disabled = !active || !available || busy || dialog.open ||
      !assignment?.activeReleaseId || !!pendingCreate || !!pendingAction;
    el('release-preview-adopt').disabled = !active || !available || busy || dialog.open ||
      !assignment?.activeReleaseId || !!pendingCreate || !!pendingAction;
    el('release-label').disabled = !active || busy || dialog.open || !!pendingCreate || !!pendingAction;
    el('release-create').disabled = locked || !!pendingAction || !el('release-label').value.trim();
    el('release-create').textContent = pendingCreate ? 'Thử lại tạo bản chụp' : 'Tạo bản chụp';
    el('release-publish').disabled = locked || !usable(detail) || !!pendingCreate;
    el('release-rollback').disabled = locked || !usable(detail) || !!pendingCreate;
    el('release-resume').hidden = !pendingAction;
    el('release-resume').disabled = locked;
    for (const button of el('release-list-body').querySelectorAll('button')) button.disabled = locked;
    el('release-reason').disabled = mutating || !!review?.attempt;
    el('release-confirm').disabled = !active || !available || busy || !review?.assignment
      || isWp08Candidate(review.target) || (!review.attempt && !usable(review.target)) || !el('release-reason').value.trim();
    el('release-confirm').textContent = review?.attempt ? 'Thử lại cùng yêu cầu' : 'Xác nhận thao tác';
    el('release-review-cancel').disabled = mutating;
    el('release-review-refresh').hidden = !review || (!!review.assignment && available && usable(review.target));
    el('release-review-refresh').disabled = busy || !active;
  }
  function renderAssignment() {
    el('release-assignment').textContent = assignment
      ? `Site ${SITE} · Kênh ${channelLabel(channel)} · revision ${assignment.revision} · Bản đang gán: ${assignment.activeReleaseId || 'Chưa có (null)'}`
      : `Site ${SITE} · Kênh ${channelLabel(channel)} · Chưa tải được revision`;
  }
  function renderList() {
    const body = el('release-list-body'); body.replaceChildren();
    for (const item of releases) {
      const tr = document.createElement('tr'); tr.dataset.releaseId = item.releaseId;
      for (const value of [item.label, item.releaseId, item.createdAt, countsText(item.counts), item.manifestSha256]) {
        const td = document.createElement('td'); td.textContent = value || '—'; tr.appendChild(td);
      }
      const cell = document.createElement('td'), button = document.createElement('button');
      button.type = 'button'; button.className = 'secondary-button compact'; button.textContent = 'Xem bản chụp';
      button.addEventListener('click', () => void showDetail(item.releaseId));
      cell.appendChild(button); tr.appendChild(cell); body.appendChild(tr);
    }
    el('release-list-empty').hidden = listing || !available || releases.length > 0;
    renderAssignment(); updateControls();
  }
  function clearDetailContent() {
    placeChangeReviewPanel?.remove();
    placeChangeReviewPanel = null;
    el('release-detail-content').replaceChildren();
  }
  function clearDetail() {
    clearTimeout(leaseTimer); leaseTimer = null;
    detailSequence++; detail = null; detailing = false;
    clearDetailContent();
    message('release-detail-message', 'Chọn một bản chụp để xem manifest bất biến.');
  }
  async function refresh() {
    const token = epoch, sequence = ++listSequence;
    // A refresh can fail (or return a different channel revision). While the
    // pointer is unknown, a previously verified preview must fail closed.
    if (previewClient.getState().releaseId)
      clearStagingPreview('Đang xác minh lại con trỏ; cần kiểm thử lại bản xem trước sau khi tải danh sách.');
    listing = true; available = false; assignment = null; releases = [];
    message('release-message', 'Đang tải bản phát hành nội bộ…'); renderList();
    try {
      const data = await request(`/admin/releases?${new URLSearchParams({siteId: SITE, channelId: channel})}`);
      if (!current(token) || sequence !== listSequence) return false;
      if (data.mode !== MODE || data.siteId !== SITE || data.channelId !== channel
        || !Number.isSafeInteger(data.assignment?.revision) || data.assignment.revision < 0
        || !(data.assignment.activeReleaseId === null || typeof data.assignment.activeReleaseId === 'string')) {
        throw new Error('Phản hồi không đúng hợp đồng phát hành; thao tác đã bị khóa.');
      }
      releases = data.releases; assignment = {...data.assignment}; available = true;
      const preview = previewClient.getState();
      if (preview.releaseId && preview.channelId === channel
        && (preview.revision !== assignment.revision || preview.releaseId !== assignment.activeReleaseId))
        clearStagingPreview('Con trỏ đã đổi; cần kiểm thử lại bản xem trước.');
      message('release-message'); return true;
    } catch (error) {
      if (!current(token) || sequence !== listSequence) return false;
      message('release-message', failure(error), true); return false;
    } finally {
      if (current(token) && sequence === listSequence) {listing = false; renderList();}
    }
  }
  async function showDetail(releaseId, readAssigned = false) {
    if (!active || !available || listing || mutating || dialog.open) return;
    const token = epoch, sequence = ++detailSequence;
    detail = null; detailing = true; clearDetailContent();
    message('release-detail-message', 'Đang tải manifest và thông tin bản chụp…'); updateControls();
    try {
      const data = await request(readAssigned
        ? `/admin/releases/active?${DETAIL_QUERY}&channelId=${encodeURIComponent(channel)}`
        : `/admin/releases/${encodeURIComponent(releaseId)}?${DETAIL_QUERY}`);
      if (!current(token) || sequence !== detailSequence) return;
      if (readAssigned && (data.channelId !== channel || data.assignment?.activeReleaseId !== releaseId ||
        data.assignment?.revision !== assignment?.revision)) {
        throw new Error('Con trỏ kênh đã thay đổi. Tải lại danh sách phát hành và thử lại.');
      }
      const expected = releases.find(item => item.releaseId === releaseId);
      // The snapshot can be very large. Keep only the pinned, reviewable metadata in UI state.
      detail = pinnedMetadata(data, releaseId, expected?.manifestSha256);
      watchPreviewLease(detail);
      const content = el('release-detail-content');
      row(content, 'Release ID bất biến', detail.releaseId);
      row(content, 'Nhãn bản chụp', detail.label);
      row(content, 'SHA-256 manifest', detail.manifestSha256);
      row(content, 'Số lượng trong bản chụp', countsText(detail.counts));
      row(content, 'Khôi phục từ Release ID', detail.restoredFromReleaseId);
      row(content, 'Hạn lease bản chụp', detail.leaseExpiresAt);
      row(content, 'Tương thích / khả dụng hiện tại', `${detail.liveContext.compatible} / ${detail.liveContext.usable}`);
      row(content, 'Source authority epoch hiện tại', detail.liveContext.sourceAuthorityEpoch);
      row(content, 'Safety epoch hiện tại', detail.liveContext.safetyEpoch);
      row(content, 'Hạn chế vật lý hiện tại', detail.liveContext.restrictionCount);
      const technical = document.createElement('details'); technical.id = 'release-technical-manifest';
      const summary = document.createElement('summary'); summary.textContent = 'Xem manifest kỹ thuật';
      const manifest = document.createElement('pre'); manifest.textContent = JSON.stringify(detail.manifest, null, 2);
      technical.append(summary, manifest);
      row(content, 'Manifest đã ghim', '').replaceChildren(technical);
      if (typeof detail.manifestSha256 === 'string' && /^[a-f0-9]{64}$/i.test(detail.manifestSha256)) {
        const qr = pendingQr?.releaseId === releaseId || (pendingQr && !pendingQr.releaseId) ? pendingQr : null;
        placeChangeReviewPanel = createPlaceChangeReviewView({detail, request, uuid, qr, attempts: candidateAttempts,
          onCreated: () => { if (current(token) && sequence === detailSequence) void refresh(); }});
        content.after(placeChangeReviewPanel);
        if (qr) pendingQr = null;
      }
      message('release-detail-message', isWp08Candidate(detail) ? 'Bản ứng viên WP08 chỉ dùng để rà soát nội dung.' : !previewValid(detail)
        ? 'Lease xem trước đã hết hạn. Chọn lại bản chụp để tải metadata hiện tại.' : usable(detail)
        ? 'Bản chụp và manifest chỉ xem, không thể chỉnh sửa. Danh mục và tầng hiện tại là nguồn có thẩm quyền.'
        : 'Bản chụp không còn tương thích hoặc khả dụng với nguồn hiện tại. Hãy tạo và kiểm tra bản chụp mới.',
        !isWp08Candidate(detail) && !usable(detail));
    } catch (error) {
      if (!current(token) || sequence !== detailSequence) return;
      if (error.status === 503) {available = false; assignment = null; renderAssignment();}
      message('release-detail-message', failure(error), true);
    } finally {
      if (current(token) && sequence === detailSequence) {detailing = false; updateControls();}
    }
  }
  function renderReview() {
    if (!review) return;
    const content = el('release-review-content'); content.replaceChildren();
    const rollback = review.action === 'rollback';
    el('release-review-title').textContent = rollback ? 'Xác nhận khôi phục nội bộ' : 'Xác nhận phát hành nội bộ';
    row(content, 'Thao tác', rollback
      ? 'Tạo bản phát hành MỚI từ bản chụp đã chọn và gán kênh nguyên tử; không ghi lại lịch sử.'
      : 'Gán bản chụp đã chọn cho kênh đã chọn.');
    row(content, 'Site / kênh đích', `${SITE} / ${channelLabel(review.channel)}`);
    row(content, 'Release ID bản chụp đích', review.target.releaseId);
    row(content, 'Nhãn', review.target.label);
    row(content, 'SHA-256 manifest đã ghim', review.target.manifestSha256);
    row(content, 'Số lượng bản chụp', countsText(review.target.counts));
    row(content, 'Tương thích / khả dụng hiện tại', `${review.target.liveContext.compatible} / ${review.target.liveContext.usable}`);
    row(content, 'Hạn lease kiểm tra hiện tại', review.target.leaseExpiresAt);
    row(content, 'Kiểm tra khi xác nhận', 'Máy chủ xác thực lại nguồn có thẩm quyền và lớp an toàn hiện tại trước khi gán.');
    row(content, 'CAS expectedRevision', review.assignment?.revision ?? 'Cần tải lại');
    row(content, 'CAS expectedActiveReleaseId', review.assignment ? review.assignment.activeReleaseId ?? 'null (chưa có)' : 'Cần tải lại');
    row(content, 'Sau xác nhận', rollback ? 'Release ID mới do máy chủ tạo; revision tăng sau khi gán.' : `Kênh trỏ tới ${review.target.releaseId}; revision tăng sau khi gán.`);
    row(content, 'Phạm vi phát hành nội bộ', 'Chỉ phát hành văn bản, danh mục và tầng; chưa chuyển bản đồ hoặc ứng dụng khách. Ảnh và biểu tượng không nằm trong bản chụp. Lớp an toàn mới nhất vẫn áp dụng trên bản chụp cũ.');
    updateControls();
  }
  function openReview(action) {
    if (!active || !available || listing || detailing || mutating || pendingCreate) return;
    if (pendingAction) {
      review = pendingAction;
      el('release-reason').value = review.attempt.reason;
      message('release-review-message', 'Chưa rõ kết quả yêu cầu trước. Thử lại giữ nguyên lý do, CAS và idempotencyKey.', true);
    } else {
      if (!usable(detail) || !assignment) {
        if (detail && !previewValid(detail)) message('release-detail-message', 'Lease xem trước đã hết hạn. Chọn lại bản chụp để tải metadata hiện tại.', true);
        updateControls(); return;
      }
      review = {action, target: detail, channel, assignment: {...assignment}, attempt: null};
      el('release-reason').value = ''; message('release-review-message');
    }
    renderReview(); if (!dialog.open) dialog.showModal(); updateControls();
  }
  async function refreshReview() {
    if (!review || listing || mutating) return;
    const token = epoch, selected = review;
    // The review gets a fresh authority check; the previous nonmodal detail is no longer current.
    clearDetail();
    // A resumed request still targets its original channel, even after browsing another channel.
    channel = selected.channel; el('release-channel').value = channel;
    selected.assignment = null; renderReview();
    const loaded = await refresh();
    if (!current(token) || review !== selected) return;
    if (loaded) {
      selected.assignment = {...assignment};
      detailing = true; updateControls();
      try {
        const data = await request(`/admin/releases/${encodeURIComponent(selected.target.releaseId)}?${DETAIL_QUERY}`);
        if (!current(token) || review !== selected) return;
        selected.target = pinnedMetadata(data, selected.target.releaseId, selected.target.manifestSha256);
        watchPreviewLease(selected.target);
        if (!usable(selected.target)) message('release-review-message', 'Nguồn có thẩm quyền đã thay đổi; bản chụp không còn tương thích hoặc khả dụng. Hãy tạo và kiểm tra bản chụp mới. Lý do vẫn được giữ lại.', true);
      } catch (error) {
        if (!current(token) || review !== selected) return;
        selected.target = {...selected.target, liveContext: {...selected.target.liveContext, usable: false}};
        if (error.status === 503) available = false;
        message('release-review-message', failure(error), true);
      } finally {
        if (current(token)) detailing = false;
      }
    }
    renderReview();
  }
  async function confirm(event) {
    event.preventDefault();
    if (el('release-confirm').disabled || !review) return;
    const token = epoch, selected = review;
    selected.attempt ||= {siteId: SITE, channelId: selected.channel,
      expectedRevision: selected.assignment.revision, expectedActiveReleaseId: selected.assignment.activeReleaseId,
      idempotencyKey: uuid(), reason: el('release-reason').value.trim()};
    pendingAction = selected; mutating = true;
    message('release-review-message', 'Đang thực hiện thao tác…'); updateControls();
    try {
      const result = await request(`/admin/releases/${encodeURIComponent(selected.target.releaseId)}/${selected.action}`,
        {method: 'POST', body: JSON.stringify(selected.attempt)});
      if (!current(token) || review !== selected) return;
      if (typeof result?.releaseId !== 'string' || !result.releaseId || !Number.isSafeInteger(result.assignment?.revision)
        || result.assignment.activeReleaseId !== result.releaseId) throw new Error('Chưa đọc được kết quả thao tác.');
      pendingAction = null; mutating = false; review = null; dialog.close();
      const loaded = await refresh();
      if (!current(token)) return;
      if (loaded) await showDetail(result.releaseId);
      if (!current(token)) return;
      const reloadFailure = loaded ? '' : ` Chưa tải lại được danh sách: ${el('release-message').textContent}`;
      message('release-message', `Đã ${selected.action === 'rollback' ? 'khôi phục thành bản phát hành mới' : 'phát hành nội bộ'}: ${result.releaseId} · revision ${result.assignment.revision}.${reloadFailure}`, !loaded);
    } catch (error) {
      if (!current(token) || review !== selected) return;
      mutating = false;
      if (error.status === 409) {
        pendingAction = null; selected.attempt = null;
        message('release-review-message', error.code === 'AUTHORITY_CHANGED'
          ? 'Nguồn có thẩm quyền đã thay đổi. Đang kiểm tra lại khả dụng; giữ nguyên bản chụp và lý do.'
          : 'Xung đột 409: kênh đã thay đổi. Đang tải lại revision; giữ nguyên bản chụp và lý do. Hãy kiểm tra CAS mới rồi xác nhận lại.', true);
        await refreshReview();
      } else if (uncertain(error)) {
        message('release-review-message', 'Chưa rõ kết quả yêu cầu. Thử lại cùng idempotencyKey, CAS và lý do để tránh tạo thao tác trùng.', true);
      } else {
        pendingAction = null; selected.attempt = null;
        if (error.status === 503) {available = false; assignment = null; selected.assignment = null; renderAssignment();}
        message('release-review-message', failure(error), true);
      }
    } finally {
      if (current(token)) {mutating = false; updateControls();}
    }
  }
  async function create(event) {
    event.preventDefault();
    if (el('release-create').disabled) return;
    const token = epoch;
    pendingCreate ||= {siteId: SITE, label: el('release-label').value.trim(), idempotencyKey: uuid()};
    const payload = pendingCreate;
    mutating = true; message('release-message', 'Đang chụp dữ liệu hiện tại, không chỉnh sửa nội dung…'); updateControls();
    try {
      const result = await request('/admin/releases', {method: 'POST', body: JSON.stringify(payload)});
      if (!current(token)) return;
      if (typeof result?.releaseId !== 'string' || !result.releaseId) throw new Error('Chưa đọc được kết quả tạo bản chụp.');
      pendingCreate = null; el('release-label').value = ''; mutating = false;
      const loaded = await refresh();
      if (current(token) && loaded) await showDetail(result.releaseId);
    } catch (error) {
      if (!current(token)) return;
      if (!uncertain(error)) pendingCreate = null;
      if (error.status === 503) {available = false; assignment = null; renderAssignment();}
      message('release-message', uncertain(error)
        ? 'Chưa rõ kết quả tạo bản chụp. Thử lại cùng nhãn và idempotencyKey để tránh tạo trùng.' : failure(error), true);
    } finally {
      if (current(token)) {mutating = false; updateControls();}
    }
  }

  el('release-create-form').addEventListener('submit', event => void create(event));
  el('release-label').addEventListener('input', updateControls);
  el('release-refresh').addEventListener('click', () => {if (!el('release-refresh').disabled) void refresh();});
  el('release-read-active').addEventListener('click', () => {
    if (!el('release-read-active').disabled && assignment?.activeReleaseId)
      void showDetail(assignment.activeReleaseId, true);
  });
  el('release-preview-adopt').addEventListener('click', () => void adoptStagingPreview());
  el('release-channel').addEventListener('change', () => {
    if (!CHANNELS.has(el('release-channel').value)) return;
    channel = el('release-channel').value; clearDetail(); clearStagingPreview();
    const url = new URL(window.location.href); url.searchParams.set('channelId', channel);
    window.history.replaceState({}, '', url); void refresh();
  });
  el('release-publish').addEventListener('click', () => openReview('publish'));
  el('release-rollback').addEventListener('click', () => openReview('rollback'));
  el('release-resume').addEventListener('click', () => openReview(pendingAction?.action));
  el('release-reason').addEventListener('input', updateControls);
  el('release-review-form').addEventListener('submit', event => void confirm(event));
  el('release-review-refresh').addEventListener('click', () => void refreshReview());
  el('release-review-cancel').addEventListener('click', () => {if (!mutating) {review = null; dialog.close(); updateControls();}});
  dialog.addEventListener('cancel', event => {if (mutating) event.preventDefault();});
  dialog.addEventListener('close', () => {review = null; updateControls();});

  return {
    async load({fromLocation = true} = {}) {
      // Re-entering the same route is a new view too; old mutation completions stay inert.
      epoch++; listSequence++; detailSequence++;
      listing = false; detailing = false; mutating = false; review = null;
      clearStagingPreview();
      if (dialog.open) dialog.close();
      active = true;
      const params = fromLocation ? new URLSearchParams(window.location.search) : null;
      const qr = params ? readLegacyQrDeepLink(params) : null;
      pendingQr = qr || null;
      if (fromLocation) {
        const requested = params.get('channelId');
        channel = CHANNELS.has(requested) ? requested : 'staging';
      }
      el('release-channel').value = channel;
      if (pendingCreate) el('release-label').value = pendingCreate.label;
      clearDetail();
      const token = epoch;
      const loaded = await refresh();
      if (!current(token)) return false;
      if (qr === false) {
        message('release-detail-message', 'Liên kết QR không hợp lệ. Để tra cứu theo revision lịch sử, hãy cung cấp Release ID cụ thể.', true);
      } else if (loaded && qr) {
        const releaseId = qr.releaseId ?? (channel === 'staging' ? assignment.activeReleaseId : null);
        if (releaseId) {
          pendingQr.releaseId = releaseId;
          await showDetail(releaseId);
        } else {
          message('release-detail-message', 'Chọn một bản chụp để tra cứu QR cũ đã nhập.');
        }
      }
      return loaded;
    },
    invalidate({logout = false} = {}) {
      active = false; epoch++; listSequence++; detailSequence++;
      listing = false; detailing = false; mutating = false; available = false;
      pendingQr = null;
      clearStagingPreview();
      assignment = null; releases = []; review = null; clearDetail();
      if (logout) {pendingCreate = null; pendingAction = null; candidateAttempts.clear();}
      el('release-label').value = ''; el('release-reason').value = '';
      message('release-message'); message('release-review-message');
      el('release-review-content').replaceChildren();
      if (dialog.open) dialog.close();
      renderList();
    }
  };
}
