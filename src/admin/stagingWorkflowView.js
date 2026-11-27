import {validateAirportRoute} from '../navigation/airportRouteValidator.js';
import {loadKioskRuntime} from '../kiosk/kioskRuntime.js';

const scope = {siteId: 'default', channelId: 'internal-test'};
const providerFixture = {
  schemaVersion: 1, profileId: 'flight-fixture', revision: 1, mappingVersion: 1,
  ...scope, dataDomain: 'flights', sourceKind: 'simulated',
  adapter: {type: 'fixture', version: 1, resourceKey: 'flight-fixture-v1', secretGeneration: 1},
  fields: [{target: 'flightNumber', source: 'FlightNo', operator: 'trim'},
    {target: 'flightDate', source: 'FlightDate', operator: 'iso8601'}],
  policy: {timeoutMs: 1000, minIntervalMs: 60000, maxRecords: 10, maxRetries: 0}
};
const first = {
  eventId: 'demo-event-1', revision: 1, effectiveAt: '2026-11-23T20:30:00+07:00',
  operationalDate: '2026-11-23', flightNumber: 'ZZ 101', codeshares: ['ZZ 102', 'ZZ102'],
  direction: 'A', originAirport: 'AAA', destinationAirport: 'BBB', statusCode: 'SCH',
  scheduled: {time: '23:50', dayOffset: 0, utcOffsetMinutes: 420}, terminal: 'T1', gate: 'A1', belt: 'B1'
};
const second = {...first, eventId: 'demo-event-2', revision: 2, statusCode: 'EST', gate: 'A2', belt: 'B2',
  estimated: {time: '00:10', dayOffset: 1, utcOffsetMinutes: 420}};
const flightFixture = {schemaVersion: 1, ...scope, scenarioId: 'arrival-update',
  registry: {airport: {AAA: 'demo-airport-a', BBB: 'demo-airport-b'}, terminal: {T1: 'demo-terminal-1'},
    gate: {A1: 'demo-gate-a1', A2: 'demo-gate-a2'}, checkIn: {}, belt: {B1: 'demo-belt-b1', B2: 'demo-belt-b2'},
    status: {SCH: 'SCHEDULED', EST: 'DELAYED'}}, events: [second, first, second]};
const kioskFixture = {kioskId:'DEMO-KIOSK-01', displayName:'Demo kiosk', description:null,
  originType:'mappedinObject', originMappedinId:'demo-origin', floorId:null, latitude:null, longitude:null,
  heading:90, defaultZoom:18, isActive:true};

function compareFlights(baseline, candidate) {
  const key = event => [event.operationalDate,event.flightNumber,event.direction,event.originAirport?.entityId ?? event.originAirport,event.destinationAirport?.entityId ?? event.destinationAirport].map(value => JSON.stringify(value)).join('|');
  const expected = new Map(baseline.latest.map(event => [key(event),event]));
  const proposed = new Map(candidate.latest.map(event => [key(event),event]));
  const missing = [], extra = [], changed = [];
  for (const [id, old] of expected) {
    const next = proposed.get(id);
    if (!next) {missing.push(id); continue;}
    const changes = {};
    for (const field of ['revision','status','times','gate','belt','terminal','checkIn','codeshares']) {
      if (JSON.stringify(old[field]) !== JSON.stringify(next[field])) changes[field] = {baseline:old[field], candidate:next[field]};
    }
    if (Object.keys(changes).length) changed.push({flight:id, changes});
  }
  for (const id of proposed.keys()) if (!expected.has(id)) extra.push(id);
  return {watermark:'DEMO', mode:'shadow-preview', baselineCount:expected.size,candidateCount:proposed.size,
    coveragePercent:expected.size ? Math.round(100*(expected.size-missing.length)/expected.size) : null,
    missing,extra,changed,quarantined:candidate.quarantined,canPromote:false,reason:'Live provider coverage, freshness and authority are unverified.'};
}

function safetyDemo(state, selection) {
  const floorId = 'demo-floor';
  const p = (longitude,latitude) => ({longitude,latitude,floorId});
  const coordinates = selection === 'detour' ? [p(0,0),p(0,2),p(4,2),p(4,0)] : [p(0,0),p(4,0)];
  const zone = {floorId,geometry:{type:'Polygon',coordinates:[[[1,-1],[3,-1],[3,1],[1,1],[1,-1]]]}};
  const zones = state === 'closed' ? [zone] : [];
  const result = {watermark:'DEMO',mode:'route-policy-preview',state,selection,canActivate:false};
  if (selection === 'unknown') return {...result,allowed:false,code:'UNVERIFIED_FLOOR'};
  try {validateAirportRoute({coordinates},zones); return {...result,allowed:true,code:'ROUTE_CLEAR'};}
  catch (error) {return {...result,allowed:false,code:error.code ?? 'ROUTE_CHECK_FAILED'};}
}

const pretty = data => JSON.stringify(data, null, 2);
const query = values => new URLSearchParams(Object.entries(values).map(([key, value]) => [key, String(value)]));
const post = body => ({method: 'POST', body: JSON.stringify(body)});
function uuid() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

export function createStagingWorkflowView({request}) {
  const el = id => document.getElementById(id);
  let active = null, generation = 0, ready = false, busy = false, health = {};
  let releases = [], assignment = null, preview = null, attempt = null;
  const output = (id, value) => { el(id).textContent = typeof value === 'string' ? value : pretty(value); };
  const candidate = () => releases.find(item => item.releaseId === el('approval-candidate').value);
  function controls() {
    const integration = ready && active === 'integrations' && !busy && health.mode === 'staging-content-only';
    const approval = ready && active === 'approvals' && !busy;
    el('provider-preview').disabled = !(integration && health.providerPlan);
    el('flight-demo-preview').disabled = !(integration && health.flightNormalization);
    el('shadow-demo-compare').disabled = !(integration && health.flightNormalization);
    el('safety-demo-run').disabled = !integration;
    el('kiosk-demo-run').disabled = !integration;
    el('approval-refresh').disabled = !approval;
    el('approval-preview').disabled = !(approval && candidate() && assignment);
    el('approval-confirm').disabled = !(approval && health.releaseApprovalExecution && preview && el('approval-reason').value.trim());
    for (const id of ['approval-schedule','approval-run']) el(id).disabled = !(approval && health.releaseApprovalExecution && el('approval-id').value.trim());
    el('approval-audit').disabled = !approval;
    for (const id of ['approval-candidate','approval-operation','approval-reason','approval-id','approval-run-at']) el(id).disabled = busy;
  }
  function invalidatePreview() {
    preview = null; attempt = null; output('approval-preview-output', ''); controls();
  }
  async function perform(outputId, work) {
    if (!ready || busy) return;
    const token = generation; busy = true; controls();
    try {const result = await work(() => token === generation); if (token === generation && result !== undefined) output(outputId, result);}
    catch (error) {if (token === generation) output(outputId, `Lỗi${error.code ? ` (${error.code})` : ''}: ${error.message}`);}
    finally {if (token === generation) {busy = false; controls();}}
  }
  async function refresh(current) {
    const data = await request(`/admin/releases?${query(scope)}`);
    if (!current()) return;
    if (!Array.isArray(data.releases) || !Number.isSafeInteger(data.assignment?.revision)) throw new Error('Danh sách release không hợp lệ.');
    releases = data.releases; assignment = data.assignment;
    const select = el('approval-candidate'); select.replaceChildren();
    for (const release of releases) {
      const option = document.createElement('option'); option.value = release.releaseId;
      option.textContent = `${release.label} · ${release.releaseId}`; select.appendChild(option);
    }
    invalidatePreview();
    output('approval-status', `Kênh nội bộ · Phiên bản ${assignment.revision} · ${releases.length} bản chụp · ${health.releaseScheduler ? 'Tự động chạy khi đến hạn' : 'Thực thi thủ công khi đến hạn'}`);
  }
  function binding() {
    const release = candidate();
    return {...scope, operation: el('approval-operation').value, candidateManifestSha256: release.manifestSha256,
      expectedRevision: assignment.revision, expectedActiveReleaseId: assignment.activeReleaseId};
  }
  function simulate(input, result, endpoint) {
    return perform(result, () => request(endpoint, post(JSON.parse(el(input).value))));
  }
  el('provider-reset').onclick = () => {
    el('provider-input').value = pretty({profile: providerFixture, fixtureRows: [
      {FlightNo:' ZZ 101 ',FlightDate:'2026-11-26T23:50:00+07:00'},
      {FlightNo:'ZZ 102',FlightDate:'2026-02-30T08:00:00+07:00'}
    ]});
    output('provider-output','');
  };
  el('flight-demo-reset').onclick = () => {el('flight-demo-input').value = pretty(flightFixture); output('flight-demo-output','');};
  el('provider-reset').click(); el('flight-demo-reset').click();
  el('provider-preview').onclick = () => simulate('provider-input','provider-output','/admin/providers/probe-plan');
  el('flight-demo-preview').onclick = () => simulate('flight-demo-input','flight-demo-output','/admin/flight-normalization/preview');
  el('shadow-demo-compare').onclick = () => perform('shadow-demo-output', async () => {
    const proposed = JSON.parse(el('flight-demo-input').value);
    const endpoint = '/admin/flight-normalization/preview';
    const [baseline, candidate] = await Promise.all([request(endpoint,post(flightFixture)),request(endpoint,post(proposed))]);
    return compareFlights(baseline,candidate);
  });
  el('safety-demo-run').onclick = () => perform('safety-demo-output', () => safetyDemo(el('safety-demo-state').value,el('safety-demo-route').value));
  el('kiosk-demo-reset').onclick = () => {el('kiosk-demo-input').value = pretty(kioskFixture); output('kiosk-demo-output','');};
  el('kiosk-demo-reset').click();
  el('kiosk-demo-run').onclick = () => perform('kiosk-demo-output', async () => {
    const config = JSON.parse(el('kiosk-demo-input').value), mode = el('kiosk-demo-mode').value;
    const state = await loadKioskRuntime('https://demo.invalid/map?mode=kiosk&kioskId=DEMO-KIOSK-01', {
      fetch: async () => ({ok: mode !== 'offline',json: async () => config}),
      findMappedinObject: id => mode !== 'missing-origin' && id === 'demo-origin' ? {id,floorId:'demo-floor'} : null,
      createCoordinate: point => {if (mode === 'missing-origin' || point.floorId !== 'demo-floor') throw new Error('Unresolved floor'); return point;},
      logger:{error() {}}
    });
    return {watermark:'DEMO',mode:'kiosk-runtime-preview',canActivate:false,...state};
  });
  el('approval-refresh').onclick = () => perform('approval-preview-output', refresh);
  for (const id of ['approval-candidate','approval-operation']) el(id).onchange = invalidatePreview;
  el('approval-reason').oninput = controls;
  el('approval-id').oninput = controls;
  el('approval-preview').onclick = () => perform('approval-preview-output', async current => {
    invalidatePreview(); const release = candidate(); const body = binding();
    const result = await request(`/admin/releases/${encodeURIComponent(release.releaseId)}/approval-preview?${query(body)}`);
    if (current()) preview = {releaseId: release.releaseId, body, hash: result.approvalPreviewSha256};
    return result;
  });
  el('approval-confirm').onclick = () => perform('approval-preview-output', async current => {
    if (!preview) throw new Error('Cần kiểm tra ứng viên trước khi duyệt.');
    const reason = el('approval-reason').value.trim();
    if (!attempt || attempt.reason !== reason) attempt = {reason, id: uuid()};
    el('approval-id').value = attempt.id;
    const result = await request(`/admin/releases/${encodeURIComponent(preview.releaseId)}/approval`, post({
      ...preview.body, approvalPreviewSha256: preview.hash, reason, idempotencyKey: attempt.id}));
    if (current()) {el('approval-id').value = result.approvalId; preview = null; attempt = null;}
    return result;
  });
  function workflowPath(action) {return `/admin/releases/approvals/${encodeURIComponent(el('approval-id').value.trim())}/${action}`;}
  el('approval-schedule').onclick = () => perform('approval-execution-output', () => request(workflowPath('schedule'), post({
    ...scope, runAt: new Date(el('approval-run-at').value).toISOString()})));
  el('approval-run').onclick = () => perform('approval-execution-output', () => request(workflowPath('run'), post(scope)));
  el('approval-audit').onclick = () => perform('approval-execution-output', async current => {
    const blob = await request(`/admin/releases/audit-export?${query({...scope, afterRevision: 0, limit: 100})}`, {}, 'blob');
    if (!current()) return;
    const url = URL.createObjectURL(blob); const link = document.createElement('a');
    link.href = url; link.download = 'wp19-release-audit.json'; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    return 'Đã tải audit (tối đa 100 sự kiện đầu tiên).';
  });
  function invalidate() {
    generation++; active = null; ready = false; busy = false; health = {}; releases = []; assignment = null;
    preview = null; attempt = null;
    for (const id of ['provider-output','flight-demo-output','shadow-demo-output','safety-demo-output','kiosk-demo-output','approval-preview-output','approval-execution-output']) output(id,'');
    el('approval-candidate').replaceChildren(); el('approval-id').value = ''; el('approval-reason').value = '';
    controls();
  }
  async function open(section, writable) {
    if (active === section && ready) return;
    invalidate(); active = section; const token = generation;
    const statusId = section === 'integrations' ? 'integration-status' : 'approval-status';
    output(statusId, 'Đang kiểm tra trạng thái chức năng…');
    try {
      const response = await fetch('/healthz', {cache:'no-store'});
      const data = await response.json();
      if (token !== generation) return;
      const staging = data.mode === 'staging-content-only' && data.database === 'MappedIn3DModels_STG';
      const operational = data.mode === 'operational-internal-preview' && ['MappedIn3DModels','MappedIn3DModels_PORTAL','MappedIn3DModels_PORTAL_REHEARSAL'].includes(data.database);
      if (!writable || !response.ok || !(staging || operational) || data.publicRuntime !== false || data.legacyWrites !== false) {
        throw new Error('Cần môi trường quản trị hợp lệ và tài khoản quản trị đã đổi mật khẩu.');
      }
      health = data; ready = true; controls();
      output(statusId, section === 'integrations' ? 'Đã xác minh cấu hình môi trường.' : 'Đã xác minh cấu hình kênh nội bộ.');
      if (section === 'approvals') await perform('approval-preview-output', refresh);
    } catch (error) {if (token === generation) output(statusId, error.message);}
  }
  controls();
  return {open, invalidate, isApplying: () => busy};
}
