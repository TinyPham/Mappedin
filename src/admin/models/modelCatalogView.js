const pageSize = 25;
const vector = values => (values ?? []).map(value => value ?? '—').join(', ');
const readiness = record => record.readiness.status === 'blocked' ? 'Cần rà soát' : 'Chưa xác minh tệp';

function appendRow(body, values) {
  const row = body.insertRow();
  for (const value of values) row.insertCell().textContent = value ?? '—';
  return row;
}

export function createModelCatalogView({ request }) {
  const el = name => document.getElementById(`model-catalog-${name}`);
  const load = el('load');
  const search = el('search');
  const table = el('rows');
  const positions = el('placements');
  let controller;
  let snapshot;
  let page = 0;

  function showPositions(template = null) {
    positions.replaceChildren();
    const items = snapshot.instances.filter(item => template
      ? item.templateMatch.templateId === template.id || item.templateMatch.candidateTemplateIds?.includes(template.id)
      : item.templateMatch.status !== 'matched');
    el('impact').hidden = false;
    el('impact-title').textContent = template ? `Vị trí liên quan đến mẫu #${template.id}` : 'Vị trí cần đối chiếu mẫu';
    el('impact-summary').textContent = template ? (template.impact.floors.map(item =>
      `${item.floorId ?? 'Thiếu tầng'} (${item.instanceCount})`).join(' · ') || 'Chưa có vị trí được xác nhận.') : '';
    for (const item of items) {
      appendRow(positions, [item.uuid, item.name, item.anchor.floorId,
        vector([item.anchor.latitude, item.anchor.longitude, item.anchor.elevation]), vector(item.transform.scale),
        vector(item.transform.rotation), readiness(item), item.issues.join(', ') || '—']);
    }
    el('impact-title').focus();
  }

  function render() {
    table.replaceChildren();
    if (!snapshot) return;
    const query = search.value.trim().toLocaleLowerCase('vi');
    const matches = snapshot.templates.filter(item => [item.id, item.name, item.assetReference].some(value =>
      String(value ?? '').toLocaleLowerCase('vi').includes(query)));
    for (const item of matches.slice(page * pageSize, (page + 1) * pageSize)) {
      const row = appendRow(table, [item.id, item.name, item.assetReference, item.thumbnailReference,
        vector(item.defaults.scale), vector(item.defaults.rotation), item.impact.matchedInstanceCount,
        readiness(item), item.issues.join(', ') || '—']);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'secondary-button compact';
      button.textContent = 'Xem vị trí';
      button.addEventListener('click', () => showPositions(item));
      row.insertCell().append(button);
    }
    el('page').textContent = matches.length ? `${page * pageSize + 1}–${Math.min((page + 1) * pageSize, matches.length)} / ${matches.length}` : 'Không có mẫu phù hợp';
    el('previous').disabled = !page;
    el('next').disabled = (page + 1) * pageSize >= matches.length;
  }

  function invalidate() {
    controller?.abort();
    controller = undefined;
    snapshot = undefined;
    page = 0;
    search.value = '';
    table.replaceChildren();
    positions.replaceChildren();
    el('output').hidden = true;
    el('impact').hidden = true;
    el('message').textContent = '';
    load.disabled = false;
  }

  load.addEventListener('click', async () => {
    invalidate();
    controller = new AbortController();
    const { signal } = controller;
    load.disabled = true;
    el('message').textContent = 'Đang tải đối chiếu model…';
    try {
      const report = await request('/admin/model-catalog', { signal });
      if (signal.aborted) return;
      if (report?.mode !== 'staging-model-catalog' || report.readOnly !== true || report.publishAllowed !== false ||
          !Array.isArray(report.templates) || !Array.isArray(report.instances)) throw new Error('Unexpected catalog');
      const { templateCount, instanceCount, matches } = report.summary;
      snapshot = report;
      el('message').textContent = `${templateCount} mẫu · ${instanceCount} vị trí · ${matches.matched} khớp · ${matches.ambiguous} mơ hồ · ${matches.unmatched + matches.unsupported} chưa đối chiếu được.`;
      el('unmatched').disabled = matches.ambiguous + matches.unmatched + matches.unsupported === 0;
      el('output').hidden = false;
      render();
    } catch {
      if (!signal.aborted) el('message').textContent = 'Không tải được đối chiếu model.';
    } finally {
      if (!signal.aborted) load.disabled = false;
    }
  });
  search.addEventListener('input', () => { page = 0; render(); });
  el('previous').addEventListener('click', () => { page--; render(); });
  el('next').addEventListener('click', () => { page++; render(); });
  el('unmatched').addEventListener('click', () => showPositions());
  return { invalidate };
}
