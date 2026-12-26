import {setupLegendEditor} from '../../src/admin/mapLegend.js';
import {setupShortcutEditor} from '../../src/admin/mapShortcuts.js';
import { can, canManageAccounts, panelAllowed } from '../../src/admin/account/permissions.js';
import { createAccountManager } from '../../src/admin/account/accountView.js';
import { createScopedControls } from '../../src/admin/account/scopedControls.js';
import { bindPortalSidebarResize } from '../../src/admin/sidebarResize.js';
import { createDashboardView } from '../../src/admin/dashboard/dashboardView.js';
import { buildMapOverviewSections } from '../../src/admin/dashboard/mapOverview.js';
import { createV3OverviewSections } from '../../src/admin/dashboard/v3Overview.js';
import { toLocationEditor, diffLocationEditor, locationSearchScore, applyPlaceContent, toPlaceContentChanges } from '../../src/admin/locations/locationAdapter.js';
import { PORTAL_SECTIONS, resolvePortalRoute, portalSectionPath } from '../../src/admin/portalRoutes.js';
import { createPlaceInventoryView } from '../../src/admin/places/placeInventoryView.js';
import { createReleasesView } from '../../src/admin/releases/releasesView.js';
import { createFloorPlanningView } from '../../src/admin/floors/floorPlanningView.js';
import { createCategoryPlanningView } from '../../src/admin/categories/categoryPlanningView.js';
import { createAssetLibraryView } from '../../src/admin/assets/assetLibraryView.js';
import { createModelCatalogView } from '../../src/admin/models/modelCatalogView.js';
import { createModelTemplatesView } from '../../src/admin/models/modelTemplatesView.js';
import { createModelFileCheckView } from '../../src/admin/models/modelFileCheckView.js';
import { createModelAssetsView } from '../../src/admin/models/modelAssetsView.js';
import { createRuntimeConfigView } from '../../src/admin/runtime/runtimeConfigView.js';
import { createStagingWorkflowView } from '../../src/admin/stagingWorkflowView.js';
import { createPortalV3View } from '../../src/admin/portalV3/portalView.js';
import { mountStoreWorkspace } from '../../src/admin/portalV3/storeWorkspaceView.js';
import { DEFAULT_KIOSK_IDLE_RESET_SECONDS, MAX_KIOSK_IDLE_RESET_SECONDS, isKioskIdleResetSeconds } from '../../src/kiosk/kioskIdleReset.js';

interface AdminSession {
  authenticated: boolean;
  username: string;
  role: 'admin' | 'operator';
  permissions: string[] | null;
  accountManagement?: boolean;
  placeRestricted?: boolean;
  mustChangePassword: boolean;
  authMode: 'database' | 'legacy';
}

interface Language {
  LanguageId: string;
  LanguageName: string;
}

interface Category {
  id: number;
  categoryId?: number;
  code: string;
  names: Record<string, string>;
}

interface LocationData {
  id?: number;
  mappedinId: string;
  categoryId: number | null;
  subCategoryId?: number | null;
  image?: string | null;
  editorImage?: string | null;
  phone?: string;
  hours?: string | null;
  revision?: string;
  translations: Record<string, { name: string; description: string; locationDetail: string }>;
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
  idleResetSeconds: number;
  isActive: boolean;
}

type ModelRecord = Record<string, any>;

class PortalApiError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = 'PortalApiError';
    this.status = status;
    this.code = code;
  }
}

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const API_BASE_URL = `${window.location.origin}/api`;

let session: AdminSession | null = null;
let accountManager: ReturnType<typeof createAccountManager> | null = null;
let scopedControls: ReturnType<typeof createScopedControls> | null = null;
let closeStoreWorkspace: (() => void) | null = null;
const has = (feature: string, ...actions: string[]) => can(session, feature, ...actions);
const fullAdmin = () => Boolean(session?.authenticated && session.role === 'admin' && !session.mustChangePassword);
const databaseWrite = (feature: string, ...actions: string[]) => session?.authMode === 'database' && has(feature, ...actions);
let languages: Language[] = [];
let categories: Category[] = [];
// Inventory memberships are SubCategoryID, independent of parent CategoryID.
let placeCategories: Category[] = [];
let locations: Record<string, LocationData> = {};
let kiosks: KioskRecord[] = [];
let models: ModelRecord[] = [];
let currentLocation: LocationData | null = null;
let legacyLocationWrites = false;
let versionedLocationWrites = false;
let stagingWorkflows = false;
let storeWorkspaceEnabled = false;
let kioskWrites = false;
let legacyMapOrigin: string | null = null;
let portalV3Site: string | null = null;
let portalV3Features = {partnerTrial: false, engagementFixtures: false, fixtures: false};
const stagingOnlySections = new Set(['places', 'assets', 'releases', 'runtime-settings', 'integrations', 'approvals', 'place-management']);
let currentPlaceContent: {placeId: string; revision: number; baseHash: string} | null = null;
let locationLoadSequence = 0;
let selectedKioskId: string | null = null;
let placeInventory: ReturnType<typeof createPlaceInventoryView> | null = null;
let releasesView: ReturnType<typeof createReleasesView> | null = null;
let floorPlanningView: ReturnType<typeof createFloorPlanningView> | null = null;
let categoryPlanningView: ReturnType<typeof createCategoryPlanningView> | null = null;
let assetLibraryView: ReturnType<typeof createAssetLibraryView> | null = null;
let modelCatalogView: ReturnType<typeof createModelCatalogView> | null = null;
let modelTemplatesView: ReturnType<typeof createModelTemplatesView> | null = null;
let modelFileCheckView: ReturnType<typeof createModelFileCheckView> | null = null;
let modelAssetsView: ReturnType<typeof createModelAssetsView> | null = null;
let runtimeConfigView: ReturnType<typeof createRuntimeConfigView> | null = null;
let stagingWorkflowView: ReturnType<typeof createStagingWorkflowView> | null = null;
let portalV3View: ReturnType<typeof createPortalV3View> | null = null;
let dashboardView: ReturnType<typeof createDashboardView> | null = null;
let overviewInitialData: Record<string, unknown> | undefined;
let overviewKiosks: KioskRecord[] | undefined;
let overviewModels: ModelRecord[] | undefined;

async function apiRequest(path: string, options: RequestInit = {}, responseType: 'json' | 'blob' = 'json') {
  if (session?.role === 'operator' && /^\/v1(?:\/|$)/i.test(path)) throw new PortalApiError(403, 'Chức năng xem trước chỉ dành cho quản trị viên.');
  const requestingSession = session;
  if (session?.role === 'operator') {
    const route = path.split('?')[0];
    const read = !options.method || options.method === 'GET';
    if (read && route === '/admin/releases' && !has('releases')) throw new PortalApiError(403, 'Cần quyền xem phát hành để chọn bản chụp. Vẫn có thể tải nhật ký nếu được cấp quyền duyệt.');
    if (read && route.startsWith('/admin/staging-publications') && !has('models')) throw new PortalApiError(403, 'Cần quyền xem model để đọc bản phát hành nội bộ.');
    if (read && route.startsWith('/admin/v3/settings/') && !has('runtime-settings')) throw new PortalApiError(403, 'Cần quyền xem cấu hình để mở hồ sơ địa điểm.');
    if (read && route === '/admin/v3/places' && new URLSearchParams(path.split('?')[1]).get('picker') === 'true' && !has('places')) {
      // The commerce list can be read without loading the separate place inventory.
      // Scoped controls disallow saving linked entities when the picker is unavailable.
      return {items: []};
    }
  }
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(`${API_BASE_URL}${path}`, {
    credentials: 'include',
    ...options,
    headers
  });

  if (response.ok && responseType === 'blob') return response.blob();
  let data: any = null;
  try { data = await response.json(); } catch { data = null; }
  if (!response.ok) {
    if (response.status === 401 && !['/auth/login','/auth/change-password'].includes(path) && !options.signal?.aborted && requestingSession === session) showLogin();
    throw new PortalApiError(response.status, data?.error || `Request failed (${response.status})`, data?.code);
  }
  return data;
}

function setMessage(id: string, message = '', error = false) {
  const target = byId<HTMLElement>(id);
  target.textContent = message;
  target.classList.toggle('error', error);
}

let legendEditor: ReturnType<typeof setupLegendEditor> | undefined;
let shortcutEditor: ReturnType<typeof setupShortcutEditor> | undefined;
function showLogin() {
  legendEditor?.reset();
  shortcutEditor?.reset();
  session = null;
  accountManager?.invalidate();
  closeStoreWorkspace?.();
  closeStoreWorkspace = null;
  scopedControls?.refresh();
  portalV3View?.invalidate();
  dashboardView?.invalidate(true);
  byId<HTMLFormElement>('change-password-form').reset();
  byId<HTMLFormElement>('admin-login-form').reset();
  if (byId<HTMLDialogElement>('location-dialog').open) byId<HTMLDialogElement>('location-dialog').close();
  locations = {}; languages = []; categories = []; placeCategories = []; kiosks = []; models = [];
  overviewInitialData = overviewKiosks = overviewModels = undefined;
  resetPortalCapabilities();
  locationLoadSequence++;
  currentLocation = null;
  currentPlaceContent = null;
  placeInventory?.invalidate();
  releasesView?.invalidate({logout: true});
  floorPlanningView?.invalidate();
  categoryPlanningView?.invalidate();
  assetLibraryView?.invalidate();
  modelCatalogView?.invalidate();
  modelTemplatesView?.invalidate();
  modelFileCheckView?.invalidate();
  modelAssetsView?.invalidate();
  runtimeConfigView?.invalidate();
  stagingWorkflowView?.invalidate();
  byId<HTMLElement>('admin-login-view').hidden = false;
  byId<HTMLElement>('admin-portal-view').hidden = true;
  session = null;
}

function showPortal(current: AdminSession) {
  session = current;
  byId<HTMLElement>('account-role').textContent = current.role === 'admin' ? 'Quản trị viên' : 'Vận hành';
  updateScopedNavigation();
  scopedControls?.refresh();
  document.querySelectorAll<HTMLElement>('[data-section-panel]').forEach(panel=>panel.classList.remove('active'));
  byId<HTMLElement>('admin-login-view').hidden = true;
  byId<HTMLElement>('admin-portal-view').hidden = false;
  byId<HTMLElement>('admin-current-user').textContent = current.username;
  byId<HTMLElement>('admin-auth-mode').textContent = current.authMode === 'database' ? 'Tài khoản cơ sở dữ liệu' : 'Tài khoản cấu hình cũ';
  byId<HTMLElement>('account-username').textContent = current.username;
  byId<HTMLElement>('account-auth-mode').textContent = current.authMode === 'database' ? 'SQL Server' : 'Biến môi trường (cũ)';

  const banner = byId<HTMLElement>('portal-global-message');
  if (current.authMode === 'legacy') {
    banner.hidden = false;
    banner.textContent = 'Portal đang dùng tài khoản legacy từ biến môi trường. Hãy áp dụng migration AdminUsers để bật đổi mật khẩu trực tiếp và thu hồi phiên theo TokenVersion.';
  } else if (current.mustChangePassword) {
    banner.hidden = false;
    banner.textContent = 'Tài khoản yêu cầu đổi mật khẩu. Vui lòng đổi mật khẩu để tiếp tục.';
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
  if (!next || !legacyMapOrigin || !fullAdmin()) return false;
  window.location.assign(new URL(next, legacyMapOrigin).href);
  return true;
}

const storeWorkspaceSection = 'store-workspace';
const storeWorkspacePath = '/admin/store-workspace';
const sectionTitles: Record<string, string> = {...PORTAL_SECTIONS, [storeWorkspaceSection]: 'Không gian cửa hàng', 'not-found': 'Không tìm thấy trang'};
let activePortalUrl = `${window.location.pathname}${window.location.search}`;

function sectionFromPath() {
  if (window.location.pathname.replace(/\/+$/, '').toLowerCase() === storeWorkspacePath) return storeWorkspaceSection;
  return resolvePortalRoute(window.location.pathname)?.section || 'dashboard';
}

function sectionPath(section: string) {
  return section === storeWorkspaceSection ? storeWorkspacePath : portalSectionPath(section);
}

function sectionAllowed(section: string, panel = 'places') {
  if (!session?.authenticated) return false;
  if (section === 'account') return true;
  if (session.mustChangePassword) return false;
  if (section === storeWorkspaceSection) {
    return storeWorkspaceEnabled && (session.placeRestricted === true || (fullAdmin() && session.authMode === 'database'));
  }
  if (session.placeRestricted === true) return false;
  if (section === 'not-found') return true;
  if (stagingOnlySections.has(section) && !stagingWorkflows) return false;
  if (section === 'place-management') {
    return Boolean(portalV3Site) && panelAllowed(session, panel)
      && (panel !== 'trial' || portalV3Features.partnerTrial)
      && (panel !== 'engagement' || portalV3Features.engagementFixtures);
  }
  return has(section);
}

function updateScopedNavigation() {
  document.querySelectorAll<HTMLElement>('[data-admin-section]').forEach(button => {
    button.hidden = !sectionAllowed(button.dataset.adminSection || '', button.dataset.v3Panel || 'places');
  });
  document.querySelectorAll<HTMLElement>('.portal-nav .nav-group-label').forEach(label => {
    let next = label.nextElementSibling as HTMLElement | null;
    let visible = false;
    while (next && !next.classList.contains('nav-group-label')) {
      if (!next.hidden) visible = true;
      next = next.nextElementSibling as HTMLElement | null;
    }
    label.hidden = !visible;
  });
}
function fallbackSection() {
  if (session?.mustChangePassword) return {section:'account',panel:undefined};
  for (const button of document.querySelectorAll<HTMLElement>('.portal-nav [data-admin-section]')) {
    const section = button.dataset.adminSection || '';
    if (section !== 'account' && sectionAllowed(section, button.dataset.v3Panel || 'places'))
      return {section,panel:button.dataset.v3Panel};
  }
  return {section:'account',panel:undefined};
}
function updateSidebar(section: string, panel: string | null = null) {
  document.querySelectorAll<HTMLElement>('.portal-nav [data-admin-section]').forEach(button => {
    const selected = button.dataset.adminSection === section &&
      (section !== 'place-management' || button.dataset.v3Panel === (panel || 'places'));
    button.classList.toggle('active', selected);
    if (selected) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
}

function activateSection(section: string, pushHistory = true, panel?: string) {
  if (!session) return;
  if (!session.mustChangePassword && ((placeInventory?.canLeave && !placeInventory.canLeave()) || floorPlanningView?.isApplying() ||
      categoryPlanningView?.isApplying() || assetLibraryView?.isApplying() || stagingWorkflowView?.isApplying())) {
    if (!pushHistory) window.history.pushState({}, '', activePortalUrl);
    return;
  }
  if (!sectionTitles[section]) section = 'not-found';
  const requestedPanel = panel ?? (pushHistory ? 'places' : new URLSearchParams(window.location.search).get('panel') ?? 'places');
  if (!sectionAllowed(section, requestedPanel)) {
    const fallback = fallbackSection();
    section = fallback.section;
    panel = fallback.panel;
    const path = sectionPath(section) + (panel ? '?' + new URLSearchParams({panel}) : '');
    window.history.replaceState({}, '', path);
    pushHistory = false;
  } else if (section === 'place-management') {
    panel = requestedPanel;
  }
  document.querySelectorAll<HTMLElement>('[data-section-panel]').forEach((panel) => {
    panel.classList.toggle('active', panel.dataset.sectionPanel === section);
  });
  document.querySelectorAll<HTMLElement>('.portal-subnav [data-admin-section]').forEach((button) => {
    const selected = button.dataset.adminSection === section;
    button.classList.toggle('active', selected);
    if (selected) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  const pageTitle = byId<HTMLElement>('portal-page-title');
  pageTitle.textContent = sectionTitles[section];
  const expandedMenu = document.querySelector<HTMLButtonElement>('.portal-menu-toggle[aria-expanded="true"]');
  if (expandedMenu) {
    expandedMenu.setAttribute('aria-expanded', 'false');
    if (expandedMenu.offsetParent) pageTitle.focus();
  }
  if (pushHistory) {
    const path = sectionPath(section);
    const nextParams = new URLSearchParams();
    if (section === 'place-management' && panel) {
      nextParams.set('panel', panel);
      if (window.location.pathname === path) {
        const channel = new URLSearchParams(window.location.search).get('channel');
        if (channel) nextParams.set('channel', channel);
      }
    }
    const nextPath = path + (nextParams.size ? `?${nextParams}` : '');
    if (window.location.pathname !== sectionPath(section) || (section === 'place-management' && panel && activePortalUrl !== nextPath)) {
      window.history.pushState({ section }, '', nextPath);
    }
  }
  const params = new URLSearchParams(window.location.search);
  updateSidebar(section, params.get('panel'));
  if (section === 'dashboard' && has('dashboard')) void dashboardView?.open();
  else dashboardView?.invalidate();
  if (section === 'account' && canManageAccounts(session)) accountManager?.open({storeWorkspace:storeWorkspaceEnabled});
  else accountManager?.invalidate();
  if (section === storeWorkspaceSection) {
    closeStoreWorkspace ??= mountStoreWorkspace(byId<HTMLElement>('store-workspace-content'), {request:apiRequest});
  } else {
    closeStoreWorkspace?.();
    closeStoreWorkspace = null;
  }
  if (section === 'places' && session) void placeInventory?.load({fromLocation: true});
  else placeInventory?.invalidate();
  if (section === 'place-management' && session && portalV3Site) {
    portalV3View?.open({site:portalV3Site,query:params.get('q')??'',placeId:params.get('place'),panel:params.get('panel')??'places',
      channel:params.get('channel')??'web',features:portalV3Features});
    scopedControls?.refresh();
  } else portalV3View?.invalidate();
  if (section === 'releases' && session) void releasesView?.load({fromLocation: true});
  else releasesView?.invalidate();
  if (section === 'floors' && session && stagingWorkflows) {
    void floorPlanningView?.open({canWrite: databaseWrite('floors','edit')});
  } else floorPlanningView?.invalidate();
  if (section === 'categories' && session && stagingWorkflows) {
    void categoryPlanningView?.open({canWrite: databaseWrite('categories','edit')});
  } else categoryPlanningView?.invalidate();
  if (section === 'assets' && session) {
    void assetLibraryView?.open({
      allowed: session.authMode === 'database' && has('assets')
    });
  } else assetLibraryView?.invalidate();
  if (section !== 'models') {
    modelCatalogView?.invalidate();
    modelFileCheckView?.invalidate();
    modelAssetsView?.invalidate();
    modelTemplatesView?.invalidate();
  } else if (session && stagingWorkflows) {
    const writable = databaseWrite('models','create') || databaseWrite('models','edit') || databaseWrite('models','approve');
    void modelAssetsView?.open({writable});
    void modelTemplatesView?.open({writable});
  }
  if (section === 'runtime-settings' && session) {
    void runtimeConfigView?.open({writable: databaseWrite('runtime-settings','edit')});
  } else runtimeConfigView?.invalidate();
  if ((section === 'integrations' || section === 'approvals') && session) {
    void stagingWorkflowView?.open(section, session.authMode === 'database' && has(section));
  } else stagingWorkflowView?.invalidate();
  activePortalUrl = `${window.location.pathname}${window.location.search}`;
  scopedControls?.refresh();
}

function getLocationName(location: LocationData) {
  return location.translations?.vn?.name || location.translations?.vi?.name || location.translations?.en?.name
    || (location as any).names?.vn || (location as any).names?.vi || (location as any).names?.en || 'Chưa đặt tên';
}

function getCategoryName(id: number | null) {
  const category = categories.find((item) => item.id === id);
  return category?.names?.vn || category?.names?.vi || category?.names?.en || category?.code || '—';
}

function setPortalCapabilities(data: any) {
  legacyLocationWrites = fullAdmin() && data?.portalCapabilities?.legacyLocationWrites === true;
  versionedLocationWrites = Boolean(has('places','edit') && data?.portalCapabilities?.versionedLocationWrites === true);
  stagingWorkflows = data?.portalCapabilities?.stagingWorkflows === true;
  storeWorkspaceEnabled = data?.portalCapabilities?.storeWorkspace === true;
  const kioskCapability = data?.portalCapabilities?.kioskWrites;
  kioskWrites = kioskCapability === true || (kioskCapability === undefined && legacyLocationWrites);
  const configuredMapOrigin = data?.portalCapabilities?.legacyMapOrigin;
  legacyMapOrigin = legacyLocationWrites ? window.location.origin : null;
  if (fullAdmin() && typeof configuredMapOrigin === 'string') {
    try {
      const url = new URL(configuredMapOrigin);
      if (url.protocol === 'https:' && url.origin === configuredMapOrigin) legacyMapOrigin = url.origin;
    } catch { /* Ignore invalid origins. */ }
  }
  portalV3Site = typeof data?.portalCapabilities?.portalV3?.siteId === 'string' ? data.portalCapabilities.portalV3.siteId : null;
  portalV3Features = {partnerTrial: data?.portalCapabilities?.portalV3?.partnerTrial === true,
    engagementFixtures: data?.portalCapabilities?.portalV3?.engagementFixtures === true,
    fixtures: fullAdmin() && Boolean(portalV3Site) && data?.portalCapabilities?.portalV3?.fixtures === true};
  const banner = document.querySelector<HTMLElement>('.portal-environment');
  if (banner) {
    const environment = data?.portalCapabilities?.environment;
    banner.dataset.environment = environment || '';
    banner.hidden = !stagingWorkflows || environment === 'production';
    banner.textContent = environment === 'production' ? ''
      : environment === 'rehearsal' ? 'Môi trường diễn tập'
      : environment === 'operational' ? 'Môi trường vận hành nội bộ' : 'Môi trường kiểm thử';
  }
  const diagnostics = document.querySelector<HTMLElement>('#integration-diagnostics');
  if (diagnostics) diagnostics.hidden = data?.portalCapabilities?.environment !== 'staging';
  document.querySelectorAll<HTMLElement>('[data-map-editor-card]').forEach(element => {element.hidden = !legacyMapOrigin;});
  document.querySelectorAll<HTMLAnchorElement>('[data-map-editor-link]').forEach(link => {
    link.hidden = !legacyMapOrigin;
    if (legacyMapOrigin) {
      link.href = `${legacyMapOrigin}/admin/map`;
      if (legacyMapOrigin !== window.location.origin) { link.target = '_blank'; link.rel = 'noopener'; }
      else { link.removeAttribute('target'); link.removeAttribute('rel'); }
    } else link.removeAttribute('href');
  });
  updateKioskWriteControls();
  updateKioskLaunchLink();
  if (!portalV3Site) portalV3View?.invalidate();
  document.querySelectorAll<HTMLElement>('[data-v3-only]').forEach(element => {element.hidden = !portalV3Site;});
  updateScopedNavigation();
  document.querySelectorAll<HTMLElement>('[data-staging-content]').forEach(panel => {
    panel.hidden = !stagingWorkflows;
  });
  document.querySelectorAll<HTMLElement>('[data-operational-content]').forEach(panel => {
    panel.hidden = stagingWorkflows;
  });
}

function resetPortalCapabilities() {
  setPortalCapabilities({portalCapabilities: {legacyLocationWrites: false, versionedLocationWrites: false, stagingWorkflows: false}});
}

function renderOperationalInventory(data: any) {
  const renderRows = (id: string, rows: string[][]) => {
    const body = byId<HTMLTableSectionElement>(id);
    body.replaceChildren();
    for (const values of rows) {
      const row = document.createElement('tr');
      for (const value of values) {
        const cell = document.createElement('td');
        cell.textContent = value;
        row.append(cell);
      }
      body.append(row);
    }
  };
  const name = (item: Category) => item.names?.vn || item.names?.vi || item.names?.en || item.code || '—';
  renderRows('operational-category-body', categories.map(item => [String(item.id), name(item)]));
  renderRows('operational-subcategory-body', placeCategories.map(item => [String(item.id), getCategoryName(item.categoryId ?? -1), name(item)]));
  const floors = Array.isArray(data?.floors) ? data.floors : [];
  renderRows('operational-floor-body', floors.map((item: any) => [String(item.code ?? item.id ?? '—'), name(item), String(item.mappedinId ?? '—')]));
}

async function loadInitialData() {
  const loadingSession = session;
  const data = await apiRequest('/init-data');
  if (!loadingSession || session !== loadingSession) return;
  setPortalCapabilities(data);
  if (loadingSession.placeRestricted === true) return;
  overviewInitialData = data ?? undefined;
  languages = Array.isArray(data?.languages) ? data.languages : [];
  categories = Array.isArray(data?.categories) ? data.categories : [];
  placeCategories = Array.isArray(data?.subcategories) ? data.subcategories : [];
  if (!stagingWorkflows) renderOperationalInventory(data);
  placeInventory?.setCategories(placeCategories);
  locations = has('locations') && data?.locations && typeof data.locations === 'object' ? data.locations : {};
  renderLocationFilters();
  renderLocations();
}

async function loadKiosks() {
  const loadingSession = session;
  if (!has('kiosks')) return;
  const data = await apiRequest('/admin/kiosks');
  if (!loadingSession || session !== loadingSession) return;
  kiosks = Array.isArray(data) ? data : [];
  overviewKiosks = Array.isArray(data) ? kiosks : undefined;
  renderKiosks();
  shortcutEditor?.refreshDevices();
}

async function loadModels() {
  const loadingSession = session;
  if (!has('models')) return;
  const data = await apiRequest('/models');
  if (!loadingSession || session !== loadingSession) return;
  models = Array.isArray(data) ? data : [];
  overviewModels = Array.isArray(data) ? models : undefined;
  renderModels();
}

async function loadPortalData(refresh = false) {
  if (!refresh) resetPortalCapabilities();
  const loadingSession = session;
  const banner = byId<HTMLElement>('portal-global-message');
  if (!loadingSession || loadingSession.mustChangePassword) return;
  banner.hidden = loadingSession.authMode !== 'legacy';
  overviewInitialData = overviewKiosks = overviewModels = undefined;
  const results = await Promise.allSettled([loadInitialData(), ...(has('kiosks') ? [loadKiosks()] : []), ...(has('models') ? [loadModels()] : [])]);
  if (!loadingSession || session !== loadingSession) return;
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length) {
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
    heading: 90, defaultZoom: 19, idleResetSeconds: DEFAULT_KIOSK_IDLE_RESET_SECONDS, isActive: true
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
  const idleReset = byId<HTMLInputElement>('kiosk-idle-reset-seconds');
  idleReset.max = String(MAX_KIOSK_IDLE_RESET_SECONDS);
  idleReset.defaultValue = String(kiosk.idleResetSeconds ?? DEFAULT_KIOSK_IDLE_RESET_SECONDS);
  idleReset.value = idleReset.defaultValue;
  byId<HTMLInputElement>('kiosk-is-active').checked = kiosk.isActive;
  updateKioskWriteControls();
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

function kioskAction() {
  return selectedKioskId ? 'edit' : 'create';
}

function updateKioskWriteControls() {
  const action = kioskAction();
  const canCreate = kioskWrites && has('kiosks', 'create');
  const writable = kioskWrites && has('kiosks', action);
  const form = byId<HTMLFormElement>('kiosk-admin-form');
  form.dataset.scopeAction = action;
  for (const control of form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('input, textarea, select')) {
    control.disabled = !writable;
  }
  const create = byId<HTMLButtonElement>('kiosk-new');
  const save = byId<HTMLButtonElement>('kiosk-save');
  create.hidden = create.disabled = !canCreate;
  save.hidden = save.disabled = !writable;
  byId<HTMLElement>('kiosk-read-only').hidden = writable;
  byId<HTMLElement>('kiosk-form-title').textContent = selectedKioskId
    ? `${writable ? 'Sửa' : 'Chi tiết'} ${selectedKioskId}`
    : writable ? 'Kiosk mới' : 'Thông tin kiosk';
}

function updateKioskLaunchLink() {
  const raw = (byId<HTMLInputElement>('kiosk-id').value || '').trim().toUpperCase();
  const valid = /^[A-Z0-9_-]+$/.test(raw);
  const path = valid ? `/kiosk/${encodeURIComponent(raw)}` : '';
  byId<HTMLElement>('kiosk-launch-url').textContent = path;
  const link = byId<HTMLAnchorElement>('kiosk-open-link');
  link.hidden = !legacyMapOrigin;
  link.href = path && legacyMapOrigin ? `${legacyMapOrigin}${path}` : '#';
  link.toggleAttribute('aria-disabled', !path || !legacyMapOrigin);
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
    idleResetSeconds: byId<HTMLInputElement>('kiosk-idle-reset-seconds').valueAsNumber,
    isActive: byId<HTMLInputElement>('kiosk-is-active').checked
  };
}

async function saveKiosk(event: Event) {
  event.preventDefault();
  if (!kioskWrites || !has('kiosks', kioskAction())) return;
  const payload = readKioskForm();
  if (!payload.kioskId || !payload.displayName) {
    setMessage('kiosk-form-message', 'Mã kiosk và tên hiển thị là bắt buộc.', true);
    return;
  }
  if (!isKioskIdleResetSeconds(payload.idleResetSeconds)) {
    setMessage('kiosk-form-message', 'Thời gian chờ phải là số giây nguyên từ 1 đến 86400.', true);
    return;
  }
  try {
    const { idleResetSeconds, ...kiosk } = payload;
    const originalTimeout = byId<HTMLInputElement>('kiosk-idle-reset-seconds').defaultValue;
    const saved = await apiRequest(`/admin/kiosks/${encodeURIComponent(payload.kioskId)}`, {
      method: 'PUT', body: JSON.stringify(
        idleResetSeconds === Number(originalTimeout) ? kiosk : payload
      )
    });
    await loadKiosks();
    selectKiosk(saved as KioskRecord);
    setMessage('kiosk-form-message', 'Đã lưu cấu hình kiosk.');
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
  const query = byId<HTMLInputElement>('searchInput').value.trim();
  const category = byId<HTMLSelectElement>('categoryFilter').value;
  const matches = Object.values(locations)
    .filter(location => !category || String(location.categoryId) === category)
    .map(location => ({ location, name: getLocationName(location) }))
    .map(item => ({ ...item, score: locationSearchScore(item.location, query, item.name) }))
    .filter(item => item.score >= 0).sort((a, b) => b.score - a.score);
  byId<HTMLElement>('location-list-count').textContent = `${matches.length} kết quả`;
  byId<HTMLElement>('location-list-empty').hidden = matches.length > 0;

  for (const { location, name } of matches) {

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
    const locale = id === 'vi' ? 'vn' : id;
    const data = location.translations?.[locale] || { name: '', description: '', locationDetail: '' };
    const tab = document.createElement('button');
    tab.type = 'button'; tab.className = `translation-tab${index === 0 ? ' active' : ''}`; tab.textContent = language.LanguageName;
    const panel = document.createElement('div');
    panel.className = `translation-panel${index === 0 ? ' active' : ''}`;
    panel.dataset.lang = id;
    const name = document.createElement('input'); name.className = 'field-name'; name.dataset.lang = id; name.value = data.name || '';
    const desc = document.createElement('textarea'); desc.className = 'field-desc'; desc.dataset.lang = id; desc.rows = 2; desc.value = data.description || '';
    const full = document.createElement('textarea'); full.className = 'field-content'; full.dataset.lang = id; full.rows = 5; full.value = data.locationDetail || '';
    panel.append(createLabeledField('Tên hiển thị', name), createLabeledField('Mô tả', desc), createLabeledField('Chi tiết vị trí', full));
    tab.addEventListener('click', () => {
      tabs.querySelectorAll('.translation-tab').forEach((item) => item.classList.remove('active'));
      content.querySelectorAll('.translation-panel').forEach((item) => item.classList.remove('active'));
      tab.classList.add('active'); panel.classList.add('active');
    });
    tabs.appendChild(tab); content.appendChild(panel);
  });
}

function populateLocationDialog(loc: LocationData) {
  byId<HTMLInputElement>('mappedinId').value = loc.mappedinId || '';
  byId<HTMLInputElement>('coverImageUrl').value = loc.image || '';
  byId<HTMLInputElement>('editorImageUrl').value = loc.editorImage || '';
  byId<HTMLInputElement>('phoneNumber').value = loc.phone || '';
  byId<HTMLInputElement>('openingHours').value = loc.hours || '';
  byId<HTMLElement>('location-category-name').textContent = getCategoryName(loc.categoryId ?? 0);
  renderTranslationEditor(loc);
}

function setLocationFieldsDisabled(disabled: boolean) {
  for (const id of ['coverImageUrl', 'editorImageUrl', 'phoneNumber', 'openingHours']) {
    byId<HTMLInputElement>(id).disabled = disabled;
  }
  byId<HTMLElement>('langTabContent').querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')
    .forEach(field => { field.disabled = disabled; });
}

async function openLocationDialog(mappedinId: string | null) {
  if (sectionAllowed('place-management','places') && mappedinId) {
    window.history.pushState({}, '', `/admin/place-management?${new URLSearchParams({q:mappedinId})}`);
    activateSection('place-management', false);
    return;
  }
  const token = ++locationLoadSequence;
  currentLocation = null;
  currentPlaceContent = null;
  const dialog = byId<HTMLDialogElement>('location-dialog');
  const summary = mappedinId ? locations[mappedinId] : null;
  byId<HTMLElement>('location-dialog-title').textContent = summary ? getLocationName(summary) : 'Chỉnh sửa khu vực';
  populateLocationDialog({ mappedinId: mappedinId || '', categoryId: summary?.categoryId ?? null, translations: {} });
  byId<HTMLElement>('langTabs').replaceChildren();
  byId<HTMLElement>('langTabContent').replaceChildren();
  setLocationFieldsDisabled(true);
  byId<HTMLButtonElement>('btnSave').disabled = true;
  const placeLink = byId<HTMLAnchorElement>('location-place-link');
  placeLink.hidden = true;
  if (mappedinId) {
    const query = new URLSearchParams({q: mappedinId});
    if (!legacyLocationWrites && summary?.subCategoryId) query.set('category', String(summary.subCategoryId));
    placeLink.href = `/admin/places?${query}`;
  }
  setMessage('location-form-message', 'Đang tải dữ liệu mới nhất từ cơ sở dữ liệu...');
  if (!dialog.open) dialog.showModal();
  if (!mappedinId) return setMessage('location-form-message', 'Chỉ có thể sửa khu vực đã đồng bộ từ Mappedin.', true);
  try {
    const raw = await apiRequest(`/admin/locations/${encodeURIComponent(mappedinId)}`);
    if (token !== locationLoadSequence || !dialog.open) return;
    currentLocation = toLocationEditor({ ...locations[mappedinId], ...raw }) as LocationData;
    if (versionedLocationWrites && raw.placeId) {
      const snapshot = await apiRequest(`/admin/places/${encodeURIComponent(raw.placeId)}/content?sourceKey=legacy-import:v1`);
      if (token !== locationLoadSequence || !dialog.open) return;
      if (snapshot.editable && snapshot.placeId === raw.placeId) {
        currentPlaceContent = snapshot;
        currentLocation = applyPlaceContent(currentLocation, snapshot) as LocationData;
      }
    }
    populateLocationDialog(currentLocation);
    const editable = legacyLocationWrites || !!currentPlaceContent;
    setLocationFieldsDisabled(!editable);
    if (currentPlaceContent && !legacyLocationWrites) {
      byId<HTMLInputElement>('coverImageUrl').disabled = true;
      byId<HTMLInputElement>('editorImageUrl').disabled = true;
    }
    byId<HTMLButtonElement>('btnSave').disabled = !editable;
    placeLink.hidden = legacyLocationWrites || !sectionAllowed('places');
    setMessage('location-form-message', legacyLocationWrites ? '' : currentPlaceContent
      ? 'Lưu nội dung vào bản nháp. Quản lý ảnh trong hồ sơ Place.'
      : 'Dữ liệu nguồn chỉ đọc trong quy trình này. Mở hồ sơ Place để chỉnh sửa nội dung theo phiên bản.');
  } catch (error: any) {
    if (token !== locationLoadSequence || !dialog.open) return;
    const duplicateSource = error.code === 'DUPLICATE_SOURCE_ID' || error.message === 'DUPLICATE_SOURCE_ID';
    const duplicateInformation = error.code === 'DUPLICATE_INFORMATION';
    placeLink.hidden = !sectionAllowed('places') || !(duplicateSource || duplicateInformation || versionedLocationWrites);
    setMessage('location-form-message', duplicateSource
      ? (stagingWorkflows ? 'Mappedin ID có nhiều bản ghi nguồn. Mở hồ sơ Place để chọn hồ sơ cần chỉnh sửa.' : 'Không xác định được bản ghi khu vực để chỉnh sửa.')
      : duplicateInformation ? (stagingWorkflows ? 'Khu vực có nhiều bản ghi thông tin nguồn. Mở hồ sơ Place để kiểm tra dữ liệu.' : 'Khu vực có nhiều bản ghi thông tin. Cần kiểm tra dữ liệu trước khi chỉnh sửa.')
      : error.message || 'Không tải được khu vực.', true);
  }
}

async function saveLocation() {
  if (!fullAdmin() && !has('places','edit')) return;
  if (!legacyLocationWrites && !currentPlaceContent) return setMessage('location-form-message', 'Mở hồ sơ Place để chỉnh sửa nội dung theo phiên bản.', true);
  if (!currentLocation || (!currentPlaceContent && !currentLocation.revision)) return setMessage('location-form-message', 'Cần tải lại hồ sơ trước khi sửa.', true);
  const token = locationLoadSequence;
  const payload: LocationData = {
    ...currentLocation,
    image: byId<HTMLInputElement>('coverImageUrl').value.trim(),
    editorImage: byId<HTMLInputElement>('editorImageUrl').value.trim(),
    phone: byId<HTMLInputElement>('phoneNumber').value.trim(),
    hours: byId<HTMLInputElement>('openingHours').value.trim(),
    translations: {}
  };
  for (const language of languages) {
    const id = language.LanguageId;
    const locale = id === 'vi' ? 'vn' : id;
    const name = (document.querySelector(`.field-name[data-lang="${id}"]`) as HTMLInputElement)?.value.trim() || '';
    const desc = (document.querySelector(`.field-desc[data-lang="${id}"]`) as HTMLTextAreaElement)?.value || '';
    const content = (document.querySelector(`.field-content[data-lang="${id}"]`) as HTMLTextAreaElement)?.value || '';
    payload.translations[locale] = { name, description: desc, locationDetail: content };
  }
  const patch = diffLocationEditor(currentLocation, payload);
  if (!Object.keys(patch).length) return setMessage('location-form-message', 'Không có thay đổi cần lưu.');
  const button = byId<HTMLButtonElement>('btnSave');
  button.disabled = true;
  setMessage('location-form-message', 'Đang lưu và xác minh dữ liệu...');
  try {
    const place = currentPlaceContent;
    if (place && !legacyLocationWrites) {
      const changes = toPlaceContentChanges(patch);
      if (!Object.keys(changes).length) return setMessage('location-form-message', 'Không có thay đổi nội dung cần lưu.');
      const saved = await apiRequest(`/admin/places/${encodeURIComponent(place.placeId)}/content?sourceKey=legacy-import:v1`, {
        method: 'PATCH', body: JSON.stringify({expectedRevision: place.revision, expectedBaseHash: place.baseHash, changes})
      });
      if (token !== locationLoadSequence) return;
      currentPlaceContent = saved;
      currentLocation = applyPlaceContent(currentLocation, saved) as LocationData;
      await loadInitialData();
      if (token === locationLoadSequence) byId<HTMLDialogElement>('location-dialog').close();
      return;
    }
    const saved = await apiRequest(`/admin/locations/${encodeURIComponent(currentLocation.mappedinId)}`, {
      method: 'PATCH', body: JSON.stringify({ expectedRevision: currentLocation.revision, patch })
    });
    if (token !== locationLoadSequence) return;
    currentLocation = toLocationEditor(saved) as LocationData;
    locations[saved.mappedinId] = { ...locations[saved.mappedinId], ...saved, ...currentLocation };
    renderLocations();
    await loadInitialData();
    if (token === locationLoadSequence) byId<HTMLDialogElement>('location-dialog').close();
  } catch (error: any) {
    if (token === locationLoadSequence) setMessage('location-form-message', error.status === 409
      ? 'Dữ liệu có xung đột hoặc đã thay đổi. Sao chép nội dung cần giữ và mở lại hồ sơ trước khi lưu.'
      : error.message || 'Không thể lưu khu vực.', true);
  } finally {
    if (token === locationLoadSequence) button.disabled = false;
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
  if (!session || session.authMode !== 'database') return;
  const changingSession = session;
  const currentPassword = byId<HTMLInputElement>('current-password').value;
  const newPassword = byId<HTMLInputElement>('new-password').value;
  const confirm = byId<HTMLInputElement>('confirm-password').value;
  if (newPassword !== confirm) return setMessage('change-password-message', 'Mật khẩu nhập lại không khớp.', true);
  byId<HTMLFormElement>('change-password-form').reset();
  try {
    const next = await apiRequest('/auth/change-password', {
      method: 'POST', body: JSON.stringify({ currentPassword, newPassword })
    });
    if (session !== changingSession) return;
    session = { ...changingSession, ...next, authMode: 'database' };
    byId<HTMLFormElement>('change-password-form').reset();
    setMessage('change-password-message', 'Đổi mật khẩu thành công. Các JWT cũ đã bị thu hồi.');
    if (session) {
      const updatedSession = session;
      showPortal(updatedSession);
      await loadPortalData();
      if (session === updatedSession) {
        activateSection(updatedSession.placeRestricted === true && storeWorkspaceEnabled ? storeWorkspaceSection : 'account', true);
      }
    }
  } catch (error: any) {
    if (session !== changingSession) return;
    setMessage('change-password-message', error.message || 'Không thể đổi mật khẩu.', true);
  }
}

async function login(event: Event) {
  event.preventDefault();
  const username = byId<HTMLInputElement>('admin-login-username').value.trim();
  const password = byId<HTMLInputElement>('admin-login-password').value;
  byId<HTMLFormElement>('admin-login-form').reset();
  setMessage('admin-login-error');
  try {
    const current = await apiRequest('/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }) as AdminSession;
    showPortal(current);
    if (current.mustChangePassword) { activateSection('account', true); return; }
    await loadPortalData();
    if (continueToRequestedAdminRoute()) return;
    if (session === current) activateSection(sectionFromPath(), false);
  } catch (error: any) {
    const message = error.status === 429 ? 'Tài khoản đang tạm khóa do đăng nhập sai nhiều lần.' : 'Tên đăng nhập hoặc mật khẩu không đúng.';
    setMessage('admin-login-error', message, true);
  }
}

async function logout() {
  showLogin();
  try { await apiRequest('/auth/logout', { method: 'POST' }); } catch { /* cookie may already be invalid */ }
  showLogin();
  window.history.replaceState({}, '', '/admin');
}

function bindEvents() {
  bindPortalSidebarResize(byId<HTMLElement>('portal-sidebar-resize'));
  const menuToggle = document.querySelector<HTMLButtonElement>('.portal-menu-toggle');
  menuToggle?.addEventListener('click', () => {
    const open = menuToggle.getAttribute('aria-expanded') === 'true';
    menuToggle.setAttribute('aria-expanded', String(!open));
  });
  menuToggle?.parentElement?.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || menuToggle.getAttribute('aria-expanded') !== 'true' || !menuToggle.offsetParent) return;
    menuToggle.setAttribute('aria-expanded', 'false');
    menuToggle.focus();
  });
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
    element.addEventListener('click', () => activateSection(element.dataset.adminSection || 'dashboard', true, element.dataset.v3Panel));
  });
  window.addEventListener('popstate', () => activateSection(sectionFromPath(), false));

  byId<HTMLInputElement>('kiosk-search').addEventListener('input', renderKiosks);
  byId<HTMLButtonElement>('kiosk-refresh').addEventListener('click', () => void loadKiosks());
  byId<HTMLButtonElement>('kiosk-new').addEventListener('click', () => {
    if (kioskWrites && has('kiosks', 'create')) selectKiosk(emptyKiosk());
  });
  byId<HTMLFormElement>('kiosk-admin-form').addEventListener('submit', saveKiosk);
  byId<HTMLSelectElement>('kiosk-origin-type').addEventListener('change', updateKioskOriginFields);
  byId<HTMLInputElement>('kiosk-id').addEventListener('input', updateKioskLaunchLink);

  byId<HTMLInputElement>('searchInput').addEventListener('input', renderLocations);
  byId<HTMLSelectElement>('categoryFilter').addEventListener('change', renderLocations);
  byId<HTMLButtonElement>('location-dialog-close').addEventListener('click', () => { locationLoadSequence++; currentLocation = null; byId<HTMLDialogElement>('location-dialog').close(); });
  byId<HTMLButtonElement>('btnSave').addEventListener('click', saveLocation);
  byId<HTMLFormElement>('change-password-form').addEventListener('submit', changePassword);
}

async function init() {
  legendEditor=setupLegendEditor(byId('legend-admin'),apiRequest,()=>has('floors','edit'));
  shortcutEditor=setupShortcutEditor(byId('shortcut-admin'),apiRequest,()=>kiosks,()=>has('kiosks','edit'));
  accountManager = createAccountManager({root:byId<HTMLElement>('account-manager'),request:apiRequest});
  scopedControls = createScopedControls({getSession:()=>session});
  placeInventory = createPlaceInventoryView({request: apiRequest,
    categoryName: (id: number) => {
      const category = placeCategories.find(item => item.id === id);
      return category?.names?.vn || category?.names?.vi || category?.names?.en || category?.code || `Danh mục #${id}`;
    }});
  releasesView = createReleasesView({request: apiRequest});
  floorPlanningView = createFloorPlanningView({request: apiRequest});
  categoryPlanningView = createCategoryPlanningView({request: apiRequest});
  assetLibraryView = createAssetLibraryView({request: apiRequest});
  modelCatalogView = createModelCatalogView({request: apiRequest});
  modelTemplatesView = createModelTemplatesView({request: apiRequest});
  modelFileCheckView = createModelFileCheckView();
  modelAssetsView = createModelAssetsView({request: apiRequest, apiBaseUrl: API_BASE_URL});
  runtimeConfigView = createRuntimeConfigView({request: apiRequest});
  stagingWorkflowView = createStagingWorkflowView({request: apiRequest});
  dashboardView = createDashboardView({
    root: byId<HTMLElement>('portal-dashboard'),
    refreshBase: () => loadPortalData(true),
    getSections: ({ days, channel, signal }) => {
      if (!has('dashboard')) return [];
      const request = (path: string, options?: RequestInit) => apiRequest(path, { ...options, signal });
      const allowed = (feature: string) => feature === 'accounts' ? canManageAccounts(session) : has(feature);
      const portalSections = portalV3Site ? createV3OverviewSections({request, allowed, days, channel}) : [];
      const allChannelSections = portalV3Site && channel !== 'all'
        ? createV3OverviewSections({request, allowed, days, channel: 'all'})
        : portalSections;
      return [
        ...portalSections.filter(({id}) => id === 'metrics'),
        ...buildMapOverviewSections({
          allowed, initialData: overviewInitialData, kiosks: overviewKiosks, models: overviewModels, request, stagingWorkflows
        }),
        ...allChannelSections.filter(({id}) => id !== 'metrics')
      ];
    }
  });
  portalV3View = createPortalV3View({root:byId<HTMLElement>('portal-v3-content'),request:apiRequest,
    navigate: (panel: string, channel: string) => {
      if (!sectionAllowed('place-management',panel)) return;
      const params = new URLSearchParams(window.location.search);
      if (panel === 'places') params.delete('panel');
      else { params.set('panel',panel); params.delete('q'); params.delete('place'); }
      if (channel === 'web') params.delete('channel');
      else params.set('channel',channel);
      const query = params.toString();
      const nextPath = portalSectionPath('place-management') + (query ? `?${query}` : '');
      if (nextPath !== activePortalUrl) window.history.pushState({}, '', nextPath);
      activePortalUrl = nextPath;
      updateSidebar('place-management',panel);
    }});
  resetPortalCapabilities();
  bindEvents();
  try {
    const current = await apiRequest('/auth/me') as AdminSession;
    showPortal(current);
    if (current.mustChangePassword) { activateSection('account', true); return; }
    selectKiosk(emptyKiosk());
    await loadPortalData();
    if (continueToRequestedAdminRoute()) return;
    if (session === current) activateSection(sectionFromPath(), false);
  } catch {
    showLogin();
  }
}

void init();
