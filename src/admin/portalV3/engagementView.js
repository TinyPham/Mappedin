const base = '/admin/v3/engagement-fixtures';
const channelLabels = {'in-app': 'Trong ứng dụng', push: 'Đẩy', email: 'Email'};
const campaignStatuses = {pending: 'Chờ mô phỏng', expired: 'Đã hết hạn',
  'simulated-delivered': 'Mô phỏng thành công', 'simulated-failed': 'Mô phỏng thất bại'};
const denials = {duplicate: 'Thông báo này đã được mô phỏng.', expired: 'Thông báo đã hết hạn.',
  'rate-limited': 'Đã đạt giới hạn lượt mô phỏng trong giờ.', 'no-consent': 'Chưa có đồng ý nhận thông báo còn hiệu lực.',
  'channel-disabled': 'Kênh này chưa được chọn.', 'flight-context-denied': 'Chưa cho phép ngữ cảnh chuyến bay mô phỏng.',
  'membership-ineligible': 'Hồ sơ chưa đủ điều kiện hội viên.'};
const auditActions = {create: 'Tạo hồ sơ', grant: 'Cấp đồng ý hội viên', revoke: 'Thu hồi hội viên',
  'opt-in': 'Đồng ý nhận thông báo', 'opt-out': 'Ngừng nhận thông báo', 'create-campaign': 'Tạo thông báo',
  'simulate-success': 'Mô phỏng gửi thành công', 'simulate-failure': 'Mô phỏng gửi thất bại'};
const localDate = new Intl.DateTimeFormat('vi-VN', {dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Ho_Chi_Minh'});

function el(parent, tag, text) {
  const node = parent.ownerDocument.createElement(tag);
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}
function select(parent, label, options) {
  const control = el(el(parent, 'label', label), 'select');
  for (const [value, title] of options) el(control, 'option', title).value = value;
  return control;
}
function checkbox(parent, label) {
  const wrapper = el(parent, 'label');
  const control = el(wrapper, 'input');
  control.type = 'checkbox';
  el(wrapper, 'span', label);
  return control;
}
function minutes(parent, label, initial, maxMs) {
  const input = el(el(parent, 'label', label), 'input');
  Object.assign(input, {type: 'number', min: 1, max: Math.floor(maxMs / 60_000), step: 1, required: true, value: initial});
  return () => Date.now() + input.valueAsNumber * 60_000;
}

/** The Portal request helper prefixes /api and supplies the admin session. */
export function mountEngagementView(root, {request}) {
  root.replaceChildren();
  el(root, 'h3', 'Hội viên và thông báo thử nghiệm');
  el(root, 'p', 'Hồ sơ và kênh gửi đều mô phỏng. Giờ hiển thị theo Việt Nam.');
  const status = el(root, 'p');
  status.className = 'form-message';
  status.setAttribute('role', 'status');
  const control = el(root, 'fieldset');
  control.className = 'stack-form';
  el(control, 'legend', 'Thao tác thử nghiệm');
  let disposed = false, busy = false;
  let catalog, scopeSelect, subjectSelect, detail, current;
  const program = () => catalog.programs.find(item => item.partnerId === scopeSelect.value);
  const collectionPath = () => `${base}/${encodeURIComponent(program().partnerId)}/${encodeURIComponent(program().programId)}/subjects`;
  const subjectPath = () => `${collectionPath()}/${encodeURIComponent(current.subjectId)}`;
  const post = (path, body) => request(path, {method: 'POST', body: JSON.stringify(body)});

  function message(value, error = false) {
    status.textContent = value;
    status.classList.toggle('error', error);
  }
  async function run(action) {
    if (busy || disposed) return;
    busy = control.disabled = true;
    message('Đang xử lý…');
    try {
      const result = await action();
      if (!disposed) message(result ?? '');
    } catch (error) {
      if (!disposed) message(error.message || 'Không hoàn tất được thao tác thử nghiệm.', true);
    } finally {
      if (!disposed) busy = control.disabled = false;
    }
  }
  function button(parent, title, action) {
    const node = el(parent, 'button', title);
    node.type = 'button';
    node.className = 'secondary-button compact';
    node.addEventListener('click', () => void run(action));
    return node;
  }
  function submit(form, title, action) {
    const node = el(form, 'button', title);
    node.type = 'submit';
    node.className = 'primary-button compact';
    form.addEventListener('submit', event => {event.preventDefault(); void run(action);});
  }
  async function loadSubject() {
    current = null;
    detail.replaceChildren();
    if (!subjectSelect.value) {
      el(detail, 'p', 'Chương trình chưa có hồ sơ mô phỏng.');
      return;
    }
    const row = await request(`${collectionPath()}/${encodeURIComponent(subjectSelect.value)}`);
    if (!disposed) render(row);
  }
  async function loadSubjects(selected = '') {
    current = null;
    subjectSelect.replaceChildren();
    detail.replaceChildren();
    const {items} = await request(collectionPath());
    if (disposed) return;
    for (const item of items) el(subjectSelect, 'option', item.subjectId).value = item.subjectId;
    if (items.some(item => item.subjectId === selected)) subjectSelect.value = selected;
    await loadSubject();
  }

  function render(row) {
    if (disposed) return;
    current = row;
    detail.replaceChildren();
    const membership = el(detail, 'fieldset');
    el(membership, 'legend', 'Đồng ý hội viên');
    const eligibility = row.membership.eligibility;
    const reason = eligibility.eligible ? 'Đủ điều kiện' :
      ({'expired': 'Đã hết hạn', 'not-yet-valid': 'Chưa có hiệu lực', 'no-consent': 'Chưa có đồng ý'})[eligibility.reason];
    el(membership, 'p', `${program().benefit}: ${reason}`);
    if (row.membership.status === 'revoked') el(membership, 'p', 'Đồng ý hội viên đã được thu hồi.');
    if (row.membership.expiresAt) el(membership, 'p', `Hết hạn ${localDate.format(row.membership.expiresAt)}`);
    const grant = el(membership, 'form');
    grant.className = 'form-grid';
    const grantExpiry = minutes(grant, 'Hiệu lực hội viên (phút)', 60, catalog.maxConsentMs);
    const save = async (suffix, values, text) => {
      render(await post(`${subjectPath()}${suffix}`, {expectedRevision: row.revision, ...values}));
      return text;
    };
    submit(grant, 'Cấp đồng ý hội viên', () => save('/membership', {action: 'grant', expiresAt: grantExpiry()}, 'Đã cấp đồng ý hội viên.'));
    if (row.membership.status === 'granted') button(membership, 'Thu hồi đồng ý hội viên', () =>
      save('/membership', {action: 'revoke'}, 'Đã thu hồi đồng ý hội viên.'));

    const preferences = el(detail, 'fieldset');
    el(preferences, 'legend', 'Đồng ý nhận thông báo');
    el(preferences, 'p', row.preferences.optedIn ? `Đã đồng ý đến ${localDate.format(row.preferences.expiresAt)}` :
      row.preferences.status === 'opted-out' ? `Đã ngừng nhận thông báo lúc ${localDate.format(row.preferences.updatedAt)}` :
        'Chưa có đồng ý nhận thông báo còn hiệu lực.');
    const options = el(preferences, 'form');
    options.className = 'form-grid';
    const channels = catalog.channels.map(channel => {
      const input = checkbox(options, channelLabels[channel]);
      input.checked = row.preferences.channels.includes(channel);
      return {channel, input};
    });
    const flight = checkbox(options, 'Cho phép ngữ cảnh chuyến bay mô phỏng');
    flight.checked = row.preferences.flightContext;
    const preferenceExpiry = minutes(options, 'Hiệu lực đồng ý nhận thông báo (phút)', 60, catalog.maxConsentMs);
    submit(options, 'Lưu đồng ý nhận thông báo', () => save('/preferences', {optedIn: true,
      channels: channels.filter(item => item.input.checked).map(item => item.channel), flightContext: flight.checked,
      expiresAt: preferenceExpiry()}, 'Đã lưu đồng ý nhận thông báo.'));
    if (row.preferences.expiresAt) button(preferences, 'Ngừng nhận thông báo', () =>
      save('/preferences', {optedIn: false}, 'Đã ngừng nhận thông báo.'));

    const campaigns = el(detail, 'fieldset');
    el(campaigns, 'legend', 'Thông báo mô phỏng');
    el(campaigns, 'p', `${catalog.rate.maxAttempts} lượt mỗi ${catalog.rate.windowMs / 60_000} phút cho mỗi hồ sơ, tính cả lượt thất bại.`);
    el(campaigns, 'p', `Thông báo đã lưu: ${row.campaigns.length}/${catalog.campaignLimit}.`);
    const draft = el(campaigns, 'form');
    draft.className = 'form-grid';
    const rule = select(draft, 'Quy tắc thông báo', catalog.rules.map(item => [item.id, item.label]));
    const channel = select(draft, 'Kênh mô phỏng', catalog.channels.map(item => [item, channelLabels[item]]));
    const campaignExpiry = minutes(draft, 'Hiệu lực thông báo (phút)', 30, catalog.maxCampaignMs);
    let pending;
    submit(draft, 'Tạo thông báo mô phỏng', async () => {
      const config = `${rule.value}/${channel.value}/${draft.querySelector('input').value}`;
      if (pending?.config !== config) pending = {config, body: {eventId: crypto.randomUUID(), ruleId: rule.value,
        channel: channel.value, expiresAt: campaignExpiry()}};
      const result = await post(`${subjectPath()}/campaigns`, pending.body);
      render(result.subject);
      return 'Đã lưu thông báo mô phỏng.';
    });
    for (const item of row.campaigns) {
      const card = el(campaigns, 'fieldset');
      el(card, 'legend', catalog.rules.find(rule => rule.id === item.ruleId)?.label);
      el(card, 'p', campaignStatuses[item.status]);
      el(card, 'p', `${channelLabels[item.channel]} · Hết hạn ${localDate.format(item.expiresAt)}`);
      if (item.attemptedAt !== null) el(card, 'p', `Mô phỏng lúc ${localDate.format(item.attemptedAt)}`);
      if (item.link?.startsWith('/viewer-v3?')) el(card, 'a', 'Mở bản đồ sân bay').href = item.link;
      const deliver = async outcome => {
        const result = await post(`${subjectPath()}/campaigns/${encodeURIComponent(item.eventId)}/deliver`, {outcome});
        render(result.subject);
        return denials[result.reason] ?? 'Đã ghi nhận kết quả mô phỏng.';
      };
      if (item.status === 'pending') {
        button(card, 'Mô phỏng thành công', () => deliver('success'));
        button(card, 'Mô phỏng thất bại', () => deliver('failure'));
      } else if (item.attemptedAt !== null) button(card, 'Kiểm tra gửi trùng', () => deliver('success'));
    }

    const audit = el(detail, 'details');
    el(audit, 'summary', 'Lịch sử thao tác');
    const entries = el(audit, 'ol');
    for (const entry of row.audit) el(entries, 'li', `${localDate.format(entry.at)} · ${auditActions[entry.action]} · Tài khoản ${entry.actorId}`);
    const removal = el(detail, 'form');
    removal.className = 'form-grid';
    checkbox(removal, 'Xác nhận xóa hồ sơ và lịch sử mô phỏng').required = true;
    submit(removal, 'Xóa hồ sơ', async () => {
      await post(`${subjectPath()}/delete`, {expectedRevision: row.revision});
      await loadSubjects();
      return 'Đã xóa hồ sơ và lịch sử mô phỏng.';
    });
  }

  void run(async () => {
    catalog = await request(base);
    if (disposed) return;
    scopeSelect = select(control, 'Chương trình hội viên', catalog.programs.map(item => [item.partnerId, item.label]));
    subjectSelect = select(control, 'Hồ sơ mô phỏng', []);
    scopeSelect.addEventListener('change', () => void run(() => loadSubjects()));
    subjectSelect.addEventListener('change', () => void run(loadSubject));
    button(control, 'Tải lại hồ sơ', () => loadSubjects(subjectSelect.value));
    button(control, 'Tạo hồ sơ mô phỏng', async () => {
      const {subjectId} = await post(collectionPath(), {});
      await loadSubjects(subjectId);
      return 'Đã tạo hồ sơ mô phỏng.';
    });
    detail = el(control, 'div');
    detail.className = 'stack-form';
    await loadSubjects();
  });
  return () => {disposed = true; root.replaceChildren();};
}
