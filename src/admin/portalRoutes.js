// Shared by the portal, Vite dev and preview. Production serves /admin/*
// through the dedicated portal entry, with /admin/map handled first.
export const PORTAL_SECTIONS = Object.freeze({
  dashboard: 'Tổng quan',
  kiosks: 'Quản lý kiosk',
  locations: 'Khu vực & POI',
  places: 'Hồ sơ Place',
  'place-management': 'Quản lý nội dung',
  categories: 'Danh mục',
  floors: 'Tòa nhà và tầng',
  assets: 'Thư viện tài nguyên',
  releases: 'Quản lý phát hành',
  models: 'Model 3D',
  'runtime-settings': 'Cấu hình hiển thị',
  integrations: 'Tích hợp dữ liệu',
  approvals: 'Duyệt và lên lịch',
  account: 'Tài khoản quản trị'
});

export function resolvePortalRoute(pathname) {
  if (typeof pathname !== 'string' || !/^\/admin(?:\/|$)/i.test(pathname)) return null;
  const normalized = pathname.replace(/\/+$/, '').toLowerCase();
  if (normalized === '/admin/map') return {kind: 'map', section: null};
  const section = normalized === '/admin' ? 'dashboard' : normalized.slice('/admin/'.length);
  return {kind: 'portal', section: Object.hasOwn(PORTAL_SECTIONS, section) ? section : 'not-found'};
}

export function portalSectionPath(section) {
  if (!Object.hasOwn(PORTAL_SECTIONS, section)) throw new Error('Unknown portal section');
  return section === 'dashboard' ? '/admin' : `/admin/${section}`;
}
