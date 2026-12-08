import {PORTAL_SECTIONS, portalSectionPath} from '../portalRoutes.js';

const maxBreakdownGroups = 8;
const auditLimit = 100;
const releaseScope = 'siteId=default&channelId=internal-test';
const missingFloor = 'Chưa xác định tầng';
const missingCategory = 'Chưa phân loại';

const metric = (label, value) => ({label, value});
const unavailable = () => ({stats: [], note: 'Chưa tải được dữ liệu.'});
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const hasId = value => (typeof value === 'string' && value.trim() !== '') || Number.isSafeInteger(value);
const nameOf = item => item.names?.vn || item.names?.vi || item.names?.en || item.code;

function breakdown(rows, labelFor) {
  const counts = new Map();
  for (const row of rows) {
    const label = labelFor(row);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const ranked = [...counts].map(([label, value]) => metric(label, value))
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label, 'vi'));
  if (ranked.length <= maxBreakdownGroups) return ranked;
  const others = ranked.slice(maxBreakdownGroups).reduce((sum, row) => sum + row.value, 0);
  return [...ranked.slice(0, maxBreakdownGroups), metric('Các nhóm còn lại', others)];
}

function statusCounts(rows, status) {
  let on = 0;
  let off = 0;
  for (const row of rows) {
    const value = status(row);
    if (value === true) on++;
    if (value === false) off++;
  }
  return {on, off, unknown: rows.length - on - off};
}

function mapCategory(id, names) {
  return hasId(id) ? names.get(String(id)) || `Danh mục ${id}` : missingCategory;
}

function floorNames(floors) {
  const names = new Map();
  for (const floor of floors ?? []) {
    for (const id of [floor.mappedinId, floor.id, floor.code]) {
      if (hasId(id) && nameOf(floor)) names.set(String(id), nameOf(floor));
    }
  }
  return names;
}

function mapFloor(id, names) {
  return hasId(id) ? names.get(String(id)) || String(id) : missingFloor;
}

function summarizeRuntime(data) {
  const {defaults, capabilities} = data ?? {};
  if (typeof defaults?.theme !== 'string' || typeof defaults?.locale !== 'string'
    || !Array.isArray(capabilities?.themes) || !Array.isArray(capabilities?.locales)
    || !capabilities.themes.includes(defaults.theme) || !capabilities.locales.includes(defaults.locale)) {
    return unavailable();
  }
  return {stats: [
    metric('Giao diện mặc định', defaults.theme),
    metric('Ngôn ngữ mặc định', defaults.locale),
    metric('Giao diện hỗ trợ', capabilities.themes.length),
    metric('Ngôn ngữ hỗ trợ', capabilities.locales.length)
  ]};
}

function summarizeReleases(data) {
  if (!Array.isArray(data?.releases) || !isCount(data.assignment?.revision)) return unavailable();
  return {
    stats: [metric('Bản chụp lưu giữ', data.releases.length), metric('Phiên bản gán', data.assignment.revision)],
    note: 'Số bản chụp của site mặc định và phiên bản gán của kênh nội bộ.'
  };
}

function summarizeAudit(data) {
  if (!Array.isArray(data?.events) || data.events.length > auditLimit
    || !(data.nextAfterRevision === null || (isCount(data.nextAfterRevision) && data.nextAfterRevision > 0))) {
    return unavailable();
  }
  const operationLabels = new Map([['publish', 'Phát hành'], ['rollback', 'Khôi phục']]);
  return {
    stats: [metric('Sự kiện trong trang audit đầu tiên', data.events.length)],
    bars: breakdown(data.events, event => operationLabels.get(event?.operation) ?? 'Thao tác khác'),
    note: data.nextAfterRevision === null
      ? 'Nhật ký gán bản phát hành của kênh nội bộ.'
      : `Tối đa ${auditLimit} sự kiện đầu tiên của kênh nội bộ. Nhật ký còn sự kiện ở trang sau.`
  };
}

/** Build lazy dashboard summaries using the same API-relative paths as the admin portal. */
export function buildMapOverviewSections({allowed, initialData, kiosks, models, request, stagingWorkflows}) {
  const sections = [];
  const canViewCategories = allowed('categories');
  const canViewFloors = allowed('floors');
  const categories = canViewCategories && Array.isArray(initialData?.categories) ? initialData.categories : undefined;
  const subcategories = canViewCategories && Array.isArray(initialData?.subcategories) ? initialData.subcategories : undefined;
  const floors = canViewFloors && Array.isArray(initialData?.floors) ? initialData.floors : undefined;
  const categoriesById = new Map((categories ?? []).map(item => [String(item.id), nameOf(item)]));
  const floorsById = floorNames(floors);

  function add(id, section, summarize) {
    sections.push({
      id,
      title: PORTAL_SECTIONS[section],
      href: portalSectionPath(section),
      async load() {
        try {
          return await summarize();
        } catch {
          return unavailable();
        }
      }
    });
  }

  function addRead(feature, section, path, summarize, id = feature) {
    if (allowed(feature)) {
      add(id, section, async () => summarize(await request(path)));
    }
  }

  if (canViewCategories) add('categories', 'categories', () => {
    if (!categories || !subcategories) return unavailable();
    return {
      stats: [metric('Danh mục', categories.length), metric('Danh mục con', subcategories.length)],
      bars: breakdown(subcategories, item => mapCategory(item.categoryId, categoriesById))
    };
  });

  if (canViewFloors) add('floors', 'floors', () => floors
    ? {stats: [metric('Tầng trong danh sách bản đồ', floors.length)]}
    : unavailable());

  if (allowed('locations')) add('locations', 'locations', () => {
    if (!isRecord(initialData?.locations)) return unavailable();
    const locations = Object.values(initialData.locations);
    return {
      stats: [metric('Khu vực & POI', locations.length)],
      bars: breakdown(locations, item => mapCategory(item?.categoryId ?? item?.CategoryID, categoriesById))
    };
  });

  if (allowed('models')) add('models', 'models', () => {
    if (!Array.isArray(models)) return unavailable();
    const {on, off, unknown} = statusCounts(models, model => {
      const value = model?.displayWebsite ?? model?.DisplayWebsite;
      return value === 1 ? true : value === 0 ? false : value;
    });
    return {
      stats: [
        metric('Model 3D', models.length), metric('Hiển thị trên web', on), metric('Ẩn trên web', off),
        ...(unknown ? [metric('Chưa rõ cấu hình hiển thị', unknown)] : [])
      ],
      bars: breakdown(models, model => mapFloor(model?.floorId ?? model?.FloorId, floorsById))
    };
  });

  if (allowed('kiosks')) add('kiosks', 'kiosks', () => {
    if (!Array.isArray(kiosks)) return unavailable();
    const {on, off, unknown} = statusCounts(kiosks, kiosk => kiosk?.isActive);
    return {
      stats: [
        metric('Kiosk', kiosks.length), metric('Cấu hình bật', on), metric('Cấu hình tắt', off),
        ...(unknown ? [metric('Chưa rõ cấu hình', unknown)] : [])
      ],
      distribution: [metric('Cấu hình bật', on), metric('Cấu hình tắt', off),
        ...(unknown ? [metric('Chưa rõ cấu hình', unknown)] : [])],
      bars: breakdown(kiosks, kiosk => mapFloor(kiosk?.floorId, floorsById)),
      note: 'Tầng lấy từ cấu hình kiosk. Trạng thái trực tuyến cần dữ liệu giám sát riêng.'
    };
  });

  if (stagingWorkflows === true) {
    addRead('assets', 'assets', '/admin/asset-library?limit=1&offset=0', data => isCount(data?.total)
      ? {stats: [metric('Tài nguyên hình ảnh', data.total)]}
      : unavailable());
    addRead('runtime-settings', 'runtime-settings', '/admin/runtime-config', summarizeRuntime);
    addRead('releases', 'releases', `/admin/releases?${releaseScope}`, summarizeReleases, 'map-releases');
    addRead('approvals', 'approvals',
      `/admin/releases/audit-export?${releaseScope}&afterRevision=0&limit=${auditLimit}`, summarizeAudit);
  }

  addRead('accounts', 'account', '/auth/users', data => {
    if (!Array.isArray(data?.items)) return unavailable();
    const {on, off, unknown} = statusCounts(data.items, item => item?.isActive);
    return {stats: [
      metric('Tài khoản quản trị', data.items.length), metric('Đang hoạt động', on), metric('Đã vô hiệu hóa', off),
      ...(unknown ? [metric('Chưa rõ trạng thái', unknown)] : [])
    ]};
  });
  return sections;
}
