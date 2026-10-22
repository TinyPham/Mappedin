interface AdminSession {
  authenticated: boolean;
  username: string;
  role: string;
  mustChangePassword: boolean;
  authMode: 'database' | 'legacy';
}

interface Language {
  LanguageId: string;
  LanguageName: string;
}

interface Category {
  id: number;
  code: string;
  names: Record<string, string>;
}

interface LocationData {
  id?: number;
  mappedinId: string;
  categoryId: number;
  slug: string;
  logo?: string;
  image?: string;
  phone?: string;
  website?: string;
  translations: Record<string, { name: string; desc: string; content: string; url: string }>;
}

interface KioskRecord {
  kioskId: string;
  displayName: string;
  description: string | null;
  originType: 'mappedinObject' | 'coordinate';
  originMappedinId: string | null;
  floorId: string | null;
  latitude: number | null;
  longitude: number | null;
  heading: number | null;
  defaultZoom: number | null;
  isActive: boolean;
}

type ModelRecord = Record<string, any>;

class PortalApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'PortalApiError';
    this.status = status;
  }
}

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const hostname = window.location.hostname;
const isLocal = hostname === 'localhost' || hostname === '127.0.0.1' || hostname.startsWith('192.168.') || hostname.startsWith('10.') || hostname.startsWith('172.');
const API_BASE_URL = isLocal ? `http://${hostname}:3002/api` : `${window.location.origin}/api`;

let session: AdminSession | null = null;
let languages: Language[] = [];
let categories: Category[] = [];
let locations: Record<string, LocationData> = {};
let kiosks: KioskRecord[] = [];
let models: ModelRecord[] = [];
let currentLocation: LocationData | null = null;
let selectedKioskId: string | null = null;

async function apiRequest(path: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${API_BASE_URL}${path}`, {
    credentials: 'include',
    ...options,
    headers
  });

  let data: any = null;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok) {
    if (response.status === 401 && path !== '/auth/login') showLogin();
    throw new PortalApiError(response.status, data?.error || `Request failed (${response.status})`);
  }
  return data;
}

function setMessage(id: string, message = '', error = false) {
  const target = byId<HTMLElement>(id);
  target.textContent = message;
  target.classList.toggle('error', error);
}

function showLogin() {
  byId<HTMLElement>('admin-login-view').hidden = false;
  byId<HTMLElement>('admin-portal-view').hidden = true;
  session = null;
}

function showPortal(current: AdminSession) {
  session = current;
  byId<HTMLElement>('admin-login-view').hidden = true;
  byId<HTMLElement>('admin-portal-view').hidden = false;
  byId<HTMLElement>('admin-current-user').textContent = current.username;
  byId<HTMLElement>('admin-auth-mode').textContent = current.authMode === 'database' ? 'Database account' : 'Legacy environment account';
  byId<HTMLElement>('account-username').textContent = current.username;
  byId<HTMLElement>('account-auth-mode').textContent = current.authMode === 'database' ? 'SQL Server' : 'Environment (legacy)';

  const banner = byId<HTMLElement>('portal-global-message');
  if (current.authMode === 'legacy') {
    banner.hidden = false;
    banner.textContent = 'Portal đang dùng tài khoản legacy từ biến môi trường. Hãy áp dụng migration AdminUsers để bật đổi mật khẩu trực tiếp và thu hồi phiên theo TokenVersion.';
  } else if (current.mustChangePassword) {
    banner.hidden = false;
    banner.textContent = 'Tài khoản yêu cầu đổi mật khẩu. Hãy mở mục Tài khoản để cập nhật ngay.';
  } else {
    banner.hidden = true;
  }
}

function getRequestedAdminNextPath() {
  const next = new URLSearchParams(window.location.search).get('next');
  if (!next) return null;
  try {
    const target = new URL(next, window.location.origin);
    if (target.origin !== window.location.origin) return null;
    if (target.pathname.replace(/\/+$/, '').toLowerCase() !== '/admin/map') return null;
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return null;
  }
}

function continueToRequestedAdminRoute() {
  const next = getRequestedAdminNextPath();
  if (!next) return false;
  window.location.assign(next);
  return true;
}

const sectionTitles: Record<string, string> = {
  dashboard: 'Tổng quan',
  kiosks: 'Quản lý kiosk',
  locations: 'Khu vực & POI',
  models: 'Model 3D',
  account: 'Tài khoản quản trị'
};

function sectionFromPath() {
  const match = window.location.pathname.match(/^\/admin\/(kiosks|locations|models|account)\/?$/i);
  return match ? match[1].toLowerCase() : 'dashboard';
}

function activateSection(section: string, pushHistory = true) {
  if (!sectionTitles[section]) section = 'dashboard';
  document.querySelectorAll<HTMLElement>('[data-section-panel]').forEach((panel) => {
    panel.classList.toggle('active', panel.dataset.sectionPanel === section);
  });
  document.querySelectorAll<HTMLElement>('.portal-nav [data-admin-section]').forEach((button) => {
    button.classList.toggle('active', button.dataset.adminSection === section);
  });
  byId<HTMLElement>('portal-page-title').textContent = sectionTitles[section];
  if (pushHistory) {
    const nextPath = section === 'dashboard' ? '/admin' : `/admin/${section}`;
    if (window.location.pathname !== nextPath) window.history.pushState({ section }, '', nextPath);
  }
}

function getLocationName(location: LocationData) {
  return location.translations?.vn?.name || location.translations?.vi?.name || location.translations?.en?.name || location.mappedinId;
}

function getCategoryName(id: number) {
  const category = categories.find((item) => item.id === id);
  return category?.names?.vn || category?.names?.vi || category?.names?.en || category?.code || '—';
}

async function loadInitialData() {
  const data = await apiRequest('/init-data');
  languages = Array.isArray(data?.languages) ? data.languages : [];
  categories = Array.isArray(data?.categories) ? data.categories : [];
  locations = data?.locations && typeof data.locations === 'object' ? data.locations : {};
  renderLocationFilters();
  renderLocations();
  byId<HTMLElement>('dashboard-location-count').textContent = String(Object.keys(locations).length);
}

async function loadKiosks() {
  const data = await apiRequest('/admin/kiosks');
  kiosks = Array.isArray(data) ? data : [];
  renderKiosks();
  byId<HTMLElement>('dashboard-kiosk-count').textContent = String(kiosks.length);
}

async function loadModels() {
  const data = await apiRequest('/models');
  models = Array.isArray(data) ? data : [];
  renderModels();
  byId<HTMLElement>('dashboard-model-count').textContent = String(models.length);
}

async function loadPortalData() {
  const results = await Promise.allSettled([loadInitialData(), loadKiosks(), loadModels()]);
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length) {
    const banner = byId<HTMLElement>('portal-global-message');
    banner.hidden = false;
    banner.textContent = 'Một phần dữ liệu quản trị chưa tải được. Kiểm tra kết nối backend/database và thử lại.';
  }
}

function renderKiosks() {
  const body = byId<HTMLTableSectionElement>('kiosk-admin-list');
  body.replaceChildren();
  const query = byId<HTMLInputElement>('kiosk-search').value.trim().toLocaleLowerCase('vi');
  const visible = kiosks.filter((item) => !query || `${item.kioskId} ${item.displayName}`.toLocaleLowerCase('vi').includes(query));

  for (const kiosk of visible) {
    const row = document.createElement('tr');
    row.dataset.selectable = 'true';
    row.classList.toggle('selected', kiosk.kioskId === selectedKioskId);
    const identity = document.createElement('td');
    const strong = document.createElement('strong');
    strong.textContent = kiosk.displayName;
    const code = document.createElement('div');
    code.className = 'field-help';
    code.textContent = kiosk.kioskId;
    identity.append(strong, code);
    const status = document.createElement('td');
    const badge = document.createElement('span');
    badge.className = `status-badge${kiosk.isActive ? ' active' : ''}`;
    badge.textContent = kiosk.isActive ? 'Bật' : 'Tắt';
    status.appendChild(badge);
    row.append(identity, status);
    row.addEventListener('click', () => selectKiosk(kiosk));
    body.appendChild(row);
  }
  byId<HTMLElement>('kiosk-list-empty').hidden = visible.length > 0;
}

function nullableNumber(value: string) {
  if (value.trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function emptyKiosk(): KioskRecord {
  return {
    kioskId: '', displayName: '', description: null, originType: 'mappedinObject',
    originMappedinId: '', floorId: null, latitude: null, longitude: null,
    heading: 90, defaultZoom: 19, isActive: true
  };
}

function selectKiosk(kiosk: KioskRecord) {
  selectedKioskId = kiosk.kioskId || null;
  byId<HTMLInputElement>('kiosk-id').value = kiosk.kioskId || '';
  byId<HTMLInputElement>('kiosk-id').readOnly = Boolean(kiosk.kioskId);
  byId<HTMLInputElement>('kiosk-display-name').value = kiosk.displayName || '';
  byId<HTMLTextAreaElement>('kiosk-description').value = kiosk.description || '';
  byId<HTMLSelectElement>('kiosk-origin-type').value = kiosk.originType;
  byId<HTMLInputElement>('kiosk-origin-mappedin-id').value = kiosk.originMappedinId || '';
  byId<HTMLInputElement>('kiosk-floor-id').value = kiosk.floorId || '';
  byId<HTMLInputElement>('kiosk-latitude').value = kiosk.latitude === null ? '' : String(kiosk.latitude);
  byId<HTMLInputElement>('kiosk-longitude').value = kiosk.longitude === null ? '' : String(kiosk.longitude);
  byId<HTMLInputElement>('kiosk-heading').value = kiosk.heading === null ? '' : String(kiosk.heading);
  byId<HTMLInputElement>('kiosk-default-zoom').value = kiosk.defaultZoom === null ? '' : String(kiosk.defaultZoom);
  byId<HTMLInputElement>('kiosk-is-active').checked = kiosk.isActive;
  byId<HTMLElement>('kiosk-form-title').textContent = kiosk.kioskId ? `Sửa ${kiosk.kioskId}` : 'Kiosk mới';
  updateKioskOriginFields();
  updateKioskLaunchLink();
  renderKiosks();
  setMessage('kiosk-form-message');
}

function updateKioskOriginFields() {
  const type = byId<HTMLSelectElement>('kiosk-origin-type').value;
  byId<HTMLElement>('kiosk-origin-object-fields').hidden = type !== 'mappedinObject';
  byId<HTMLElement>('kiosk-origin-coordinate-fields').hidden = type !== 'coordinate';
}

function updateKioskLaunchLink() {
  const raw = byId<HTMLInputElement>('kiosk-id').value.trim().toUpperCase();
  const valid = /^[A-Z0-9_-]+$/.test(raw);
  const path = valid ? `/kiosk/${encodeURIComponent(raw)}` : '';
  byId<HTMLElement>('kiosk-launch-url').textContent = path;
  const link = byId<HTMLAnchorElement>('kiosk-open-link');
  link.href = path || '#';
  link.toggleAttribute('aria-disabled', !path);
}

function readKioskForm(): KioskRecord {
  const originType = byId<HTMLSelectElement>('kiosk-origin-type').value as KioskRecord['originType'];
  return {
    kioskId: byId<HTMLInputElement>('kiosk-id').value.trim().toUpperCase(),
    displayName: byId<HTMLInputElement>('kiosk-display-name').value.trim(),
    description: byId<HTMLTextAreaElement>('kiosk-description').value.trim() || null,
    originType,
    originMappedinId: originType === 'mappedinObject' ? (byId<HTMLInputElement>('kiosk-origin-mappedin-id').value.trim() || null) : null,
    floorId: originType === 'coordinate' ? (byId<HTMLInputElement>('kiosk-floor-id').value.trim() || null) : null,
    latitude: originType === 'coordinate' ? nullableNumber(byId<HTMLInputElement>('kiosk-latitude').value) : null,
    longitude: originType === 'coordinate' ? nullableNumber(byId<HTMLInputElement>('kiosk-longitude').value) : null,
    heading: nullableNumber(byId<HTMLInputElement>('kiosk-heading').value),
    defaultZoom: nullableNumber(byId<HTMLInputElement>('kiosk-default-zoom').value),
    isActive: byId<HTMLInputElement>('kiosk-is-active').checked
  };
}

async function saveKiosk(event: Event) {
  event.preventDefault();
  const payload = readKioskForm();
  if (!payload.kioskId || !payload.displayName) {
    setMessage('kiosk-form-message', 'Mã kiosk và tên hiển thị là bắt buộc.', true);
    return;
  }
  try {
    const saved = await apiRequest(`/admin/kiosks/${encodeURIComponent(payload.kioskId)}`, {
      method: 'PUT', body: JSON.stringify(payload)
    });
    setMessage('kiosk-form-message', 'Đã lưu cấu hình kiosk.');
    await loadKiosks();
    selectKiosk(saved as KioskRecord);
  } catch (error: any) {
    setMessage('kiosk-form-message', error.message || 'Không thể lưu kiosk.', true);
  }
}

function renderLocationFilters() {
  const select = byId<HTMLSelectElement>('categoryFilter');
  select.replaceChildren(new Option('Tất cả danh mục', ''));
  for (const category of categories) select.add(new Option(getCategoryName(category.id), String(category.id)));
}

function renderLocations() {
  const body = byId<HTMLTableSectionElement>('locationTableBody');
  body.replaceChildren();
  const query = byId<HTMLInputElement>('searchInput').value.trim().toLocaleLowerCase('vi');
  const category = byId<HTMLSelectElement>('categoryFilter').value;

  for (const location of Object.values(locations)) {
    const name = getLocationName(location);
    if (category && String(location.categoryId) !== category) continue;
    if (query && !`${name} ${location.mappedinId}`.toLocaleLowerCase('vi').includes(query)) continue;

    const row = document.createElement('tr');
    const id = document.createElement('td'); id.textContent = location.mappedinId;
    const cat = document.createElement('td'); cat.textContent = getCategoryName(location.categoryId);
    const display = document.createElement('td'); display.textContent = name;
    const actions = document.createElement('td');
    const edit = document.createElement('button');
    edit.className = 'secondary-button compact'; edit.type = 'button'; edit.textContent = 'Sửa';
    edit.addEventListener('click', () => openLocationDialog(location.mappedinId));
    actions.appendChild(edit);
    row.append(id, cat, display, actions);
    body.appendChild(row);
  }
}

function createLabeledField(labelText: string, element: HTMLInputElement | HTMLTextAreaElement) {
  const label = document.createElement('label');
  const title = document.createElement('span'); title.textContent = labelText;
  label.append(title, element);
  return label;
}

function renderTranslationEditor(location: LocationData) {
  const tabs = byId<HTMLElement>('langTabs');
  const content = byId<HTMLElement>('langTabContent');
  tabs.replaceChildren(); content.replaceChildren();
  languages.forEach((language, index) => {
    const id = language.LanguageId;
    const data = location.translations?.[id] || { name: '', desc: '', content: '', url: '' };
    const tab = document.createElement('button');
    tab.type = 'button'; tab.className = `translation-tab${index === 0 ? ' active' : ''}`; tab.textContent = language.LanguageName;
    const panel = document.createElement('div');
    panel.className = `translation-panel${index === 0 ? ' active' : ''}`;
    panel.dataset.lang = id;
    const name = document.createElement('input'); name.className = 'field-name'; name.dataset.lang = id; name.value = data.name || '';
    const desc = document.createElement('textarea'); desc.className = 'field-desc'; desc.dataset.lang = id; desc.rows = 2; desc.value = data.desc || '';
    const full = document.createElement('textarea'); full.className = 'field-content'; full.dataset.lang = id; full.rows = 5; full.value = data.content || '';
    panel.append(createLabeledField('Tên hiển thị', name), createLabeledField('Mô tả ngắn', desc), createLabeledField('Nội dung đầy đủ', full));
    tab.addEventListener('click', () => {
      tabs.querySelectorAll('.translation-tab').forEach((item) => item.classList.remove('active'));
      content.querySelectorAll('.translation-panel').forEach((item) => item.classList.remove('active'));
      tab.classList.add('active'); panel.classList.add('active');
    });
    tabs.appendChild(tab); content.appendChild(panel);
  });
}

function openLocationDialog(mappedinId: string | null) {
  currentLocation = mappedinId ? locations[mappedinId] : {
    mappedinId: '', categoryId: categories[0]?.id || 1, slug: '', translations: {}
  };
  const loc = currentLocation;
  byId<HTMLInputElement>('mappedinId').value = loc.mappedinId || '';
  byId<HTMLInputElement>('slugKey').value = loc.slug || '';
  byId<HTMLInputElement>('logoUrl').value = loc.logo || '';
  byId<HTMLInputElement>('coverImageUrl').value = loc.image || '';
  byId<HTMLInputElement>('phoneNumber').value = loc.phone || '';
  byId<HTMLInputElement>('websiteLink').value = loc.website || '';
  const category = byId<HTMLSelectElement>('categoryId');
  category.replaceChildren();
  for (const item of categories) category.add(new Option(getCategoryName(item.id), String(item.id), false, item.id === loc.categoryId));
  renderTranslationEditor(loc);
  byId<HTMLElement>('location-dialog-title').textContent = mappedinId ? 'Chỉnh sửa khu vực' : 'Thêm khu vực';
  setMessage('location-form-message');
  byId<HTMLDialogElement>('location-dialog').showModal();
}

async function saveLocation() {
  const mappedinId = byId<HTMLInputElement>('mappedinId').value.trim();
  if (!mappedinId) return setMessage('location-form-message', 'Mappedin ID là bắt buộc.', true);
  const payload: LocationData = {
    mappedinId,
    categoryId: Number(byId<HTMLSelectElement>('categoryId').value),
    slug: byId<HTMLInputElement>('slugKey').value.trim(),
    logo: byId<HTMLInputElement>('logoUrl').value.trim(),
    image: byId<HTMLInputElement>('coverImageUrl').value.trim(),
    phone: byId<HTMLInputElement>('phoneNumber').value.trim(),
    website: byId<HTMLInputElement>('websiteLink').value.trim(),
    translations: {}
  };
  for (const language of languages) {
    const id = language.LanguageId;
    const name = (document.querySelector(`.field-name[data-lang="${id}"]`) as HTMLInputElement)?.value.trim() || '';
    if (!name) continue;
    const desc = (document.querySelector(`.field-desc[data-lang="${id}"]`) as HTMLTextAreaElement)?.value || '';
    const content = (document.querySelector(`.field-content[data-lang="${id}"]`) as HTMLTextAreaElement)?.value || '';
    payload.translations[id] = { name, desc, content, url: payload.slug ? `/${id}/${payload.slug}` : '' };
  }
  try {
    await apiRequest('/admin/locations', { method: 'POST', body: JSON.stringify(payload) });
    setMessage('location-form-message', 'Đã lưu khu vực.');
    await loadInitialData();
    byId<HTMLDialogElement>('location-dialog').close();
  } catch (error: any) {
    setMessage('location-form-message', error.message || 'Không thể lưu khu vực.', true);
  }
}

function renderModels() {
  const body = byId<HTMLTableSectionElement>('model-admin-list');
  body.replaceChildren();
  for (const model of models) {
    const row = document.createElement('tr');
    for (const value of [model.uuid ?? model.UUID ?? '—', model.name ?? model.ModelName ?? '—', model.floorId ?? model.FloorId ?? '—', model.url ?? model.ModelURL ?? '—']) {
      const cell = document.createElement('td'); cell.textContent = String(value); row.appendChild(cell);
    }
    body.appendChild(row);
  }
  byId<HTMLElement>('model-list-empty').hidden = models.length > 0;
}

async function changePassword(event: Event) {
  event.preventDefault();
  const currentPassword = byId<HTMLInputElement>('current-password').value;
  const newPassword = byId<HTMLInputElement>('new-password').value;
  const confirm = byId<HTMLInputElement>('confirm-password').value;
  if (newPassword !== confirm) return setMessage('change-password-message', 'Mật khẩu nhập lại không khớp.', true);
  try {
    const next = await apiRequest('/auth/change-password', {
      method: 'POST', body: JSON.stringify({ currentPassword, newPassword })
    });
    session = { ...(session as AdminSession), ...next, authMode: 'database' };
    byId<HTMLFormElement>('change-password-form').reset();
    setMessage('change-password-message', 'Đổi mật khẩu thành công. Các JWT cũ đã bị thu hồi.');
    if (session) showPortal(session);
  } catch (error: any) {
    setMessage('change-password-message', error.message || 'Không thể đổi mật khẩu.', true);
  }
}

async function login(event: Event) {
  event.preventDefault();
  const username = byId<HTMLInputElement>('admin-login-username').value.trim();
  const password = byId<HTMLInputElement>('admin-login-password').value;
  setMessage('admin-login-error');
  try {
    const current = await apiRequest('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }) as AdminSession;
    showPortal(current);
    if (continueToRequestedAdminRoute()) return;
    activateSection(sectionFromPath(), false);
    await loadPortalData();
  } catch (error: any) {
    const message = error.status === 429 ? 'Tài khoản đang tạm khóa do đăng nhập sai nhiều lần.' : 'Tên đăng nhập hoặc mật khẩu không đúng.';
    setMessage('admin-login-error', message, true);
  }
}

async function logout() {
  try { await apiRequest('/auth/logout', { method: 'POST' }); } catch { /* cookie may already be invalid */ }
  showLogin();
  window.history.replaceState({}, '', '/admin');
}

function bindEvents() {
  byId<HTMLFormElement>('admin-login-form').addEventListener('submit', login);
  byId<HTMLButtonElement>('admin-logout').addEventListener('click', logout);
  byId<HTMLButtonElement>('admin-login-password-toggle').addEventListener('click', () => {
    const input = byId<HTMLInputElement>('admin-login-password');
    const toggle = byId<HTMLButtonElement>('admin-login-password-toggle');
    const showIcon = toggle.querySelector<SVGElement>('[data-password-icon="show"]');
    const hideIcon = toggle.querySelector<SVGElement>('[data-password-icon="hide"]');
    const revealPassword = input.type === 'password';
    input.type = revealPassword ? 'text' : 'password';
    toggle.setAttribute('aria-pressed', String(revealPassword));
    toggle.setAttribute('aria-label', revealPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu');
    showIcon?.toggleAttribute('hidden', revealPassword);
    hideIcon?.toggleAttribute('hidden', !revealPassword);
  });
  document.querySelectorAll<HTMLElement>('[data-admin-section]').forEach((element) => {
    element.addEventListener('click', () => activateSection(element.dataset.adminSection || 'dashboard'));
  });
  window.addEventListener('popstate', () => activateSection(sectionFromPath(), false));

  byId<HTMLInputElement>('kiosk-search').addEventListener('input', renderKiosks);
  byId<HTMLButtonElement>('kiosk-refresh').addEventListener('click', () => void loadKiosks());
  byId<HTMLButtonElement>('kiosk-new').addEventListener('click', () => selectKiosk(emptyKiosk()));
  byId<HTMLFormElement>('kiosk-admin-form').addEventListener('submit', saveKiosk);
  byId<HTMLSelectElement>('kiosk-origin-type').addEventListener('change', updateKioskOriginFields);
  byId<HTMLInputElement>('kiosk-id').addEventListener('input', updateKioskLaunchLink);

  byId<HTMLInputElement>('searchInput').addEventListener('input', renderLocations);
  byId<HTMLSelectElement>('categoryFilter').addEventListener('change', renderLocations);
  byId<HTMLButtonElement>('location-new').addEventListener('click', () => openLocationDialog(null));
  byId<HTMLButtonElement>('location-dialog-close').addEventListener('click', () => byId<HTMLDialogElement>('location-dialog').close());
  byId<HTMLButtonElement>('btnSave').addEventListener('click', saveLocation);
  byId<HTMLFormElement>('change-password-form').addEventListener('submit', changePassword);
}

async function init() {
  bindEvents();
  try {
    const current = await apiRequest('/auth/me') as AdminSession;
    showPortal(current);
    if (continueToRequestedAdminRoute()) return;
    activateSection(sectionFromPath(), false);
    selectKiosk(emptyKiosk());
    await loadPortalData();
  } catch {
    showLogin();
  }
}

void init();
