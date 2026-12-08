const api = '/admin/v3';
const channels = {web: 'Website', kiosk: 'Kiosk', mobile: 'Ứng dụng di động'};
const bookingStatuses = {
  pending: 'Đang chờ đối tác', confirmed: 'Đã xác nhận', failed: 'Thất bại',
  cancelled: 'Đã hủy', expired: 'Hết hạn',
};
const releaseStatuses = {
  candidate: 'Chờ duyệt', approved: 'Đã duyệt', scheduled: 'Đã lên lịch',
  published: 'Đã phát hành', superseded: 'Hết hiệu lực',
};
const interactionTypes = {
  search: 'Tìm kiếm', 'place-open': 'Mở địa điểm', 'campaign-impression': 'Hiển thị ưu đãi',
  'campaign-open': 'Mở ưu đãi', 'route-request': 'Yêu cầu chỉ đường', 'booking-referral': 'Mở trang đặt chỗ',
};
const providerStatuses = {
  fresh: 'Còn hiệu lực', stale: 'Quá hạn', unknown: 'Chưa xác định', partial: 'Thiếu dữ liệu',
  disabled: 'Đã tắt', unconnected: 'Chưa kết nối thật',
};
const dayMs = 86_400_000;
const vietnamOffsetMs = 7 * 3_600_000;

const point = (label, value) => ({label, value});
const total = rows => rows.reduce((sum, row) => sum + row.total, 0);
const breakdown = (labels, rows, field) => Object.entries(labels).map(([key, label]) =>
  point(label, total(rows.filter(row => row[field] === key))));

async function loadMetrics(request, days, channel) {
  const query = new URLSearchParams({days: String(days)});
  if (channel !== 'all') query.set('channel', channel);
  const {items, asOfDay} = await request(`${api}/metrics?${query}`);
  const serverDay = Date.parse(asOfDay);
  const today = Math.floor((Number.isFinite(serverDay) ? serverDay : Date.now() + vietnamOffsetMs) / dayMs);
  const trend = Array.from({length: days}, (_, index) => {
    const day = new Date((today - days + 1 + index) * dayMs).toISOString().slice(0, 10);
    return point(day, total(items.filter(row => row.day === day)));
  });
  return {
    stats: [point('Tổng lượt tương tác', total(items))],
    bars: breakdown(interactionTypes, items, 'kind'),
    trend,
    note: 'Số liệu ẩn danh từ các lượt tương tác được chia sẻ, tính theo giờ Việt Nam.',
  };
}

async function loadBookings(request, targets) {
  const groups = await Promise.all(targets.map(async target => {
    const {items} = await request(`${api}/bookings/${target}?summary=true`);
    return {target, items};
  }));
  const items = groups.flatMap(group => group.items);
  return {
    stats: [point('Tổng yêu cầu đặt chỗ', total(items)),
      ...groups.map(({target, items}) => point(channels[target], total(items)))],
    bars: breakdown(bookingStatuses, items, 'status'),
  };
}

async function loadReleases(request, targets) {
  const groups = await Promise.all(targets.map(async target => {
    const data = await request(`${api}/releases?channel=${target}`);
    return {target, ...data};
  }));
  const releases = groups.flatMap(group => group.releases);
  return {
    stats: groups.map(({target, head}) =>
      point(`Phiên bản đang sử dụng · ${channels[target]}`, head.releaseId ? head.revision : 'Chưa phát hành')),
    bars: Object.entries(releaseStatuses).map(([state, label]) =>
      point(label, releases.filter(row => row.state === state).length)),
    note: 'Thống kê trạng thái dựa trên tối đa 60 bản phát hành gần nhất mỗi kênh.',
  };
}

/**
 * @typedef {{label: string, value: number | string}} OverviewPoint
 * @typedef {{stats: OverviewPoint[], bars?: OverviewPoint[], trend?: OverviewPoint[], distribution?: OverviewPoint[], note?: string}} OverviewData
 * @typedef {{id: string, title: string, href: string, load: () => Promise<OverviewData>}} OverviewSection
 * @param {{
 *   request: (path: string) => Promise<any>,
 *   allowed: (feature: string) => boolean,
 *   days: number | string,
 *   channel: 'all' | 'web' | 'kiosk' | 'mobile'
 * }} options
 * @returns {OverviewSection[]}
 */
export function createV3OverviewSections({request, allowed, days, channel}) {
  const period = [7, 14, 30].includes(Number(days)) ? Number(days) : 30;
  const targets = channel === 'all' ? Object.keys(channels) : [channel];
  const sections = [];
  const add = (feature, id, panel, title, load, byChannel = false) => {
    if (!allowed(feature)) return;
    const query = new URLSearchParams({panel});
    if (byChannel) query.set('channel', channel);
    sections.push({id, title, href: `/admin/place-management?${query}`, load});
  };

  add('dashboard', 'metrics', 'metrics', 'Tương tác', () => loadMetrics(request, period, channel), true);
  add('places', 'places', 'places', 'Hồ sơ địa điểm', async () => {
    const {total, active, navigable, floors} = await request(`${api}/places?summary=true`);
    return {stats: [point('Tổng hồ sơ', total), point('Đang bật', active), point('Có chỉ đường', navigable)],
      bars: floors, note: 'Biểu đồ đếm các hồ sơ đang bật theo tầng.'};
  });
  for (const [feature, kind, title] of [
    ['services', 'service', 'Dịch vụ'],
    ['partners', 'partner', 'Đối tác và thương hiệu'],
    ['campaigns', 'campaign', 'Ưu đãi'],
  ]) {
    add(feature, feature, kind, title, async () => {
      const {items} = await request(`${api}/entities/${kind}`);
      const enabled = items.filter(({value}) => (kind === 'campaign' ? value.enabled : value.active) === true);
      const stats = [point('Bản nháp', items.length), point('Đã bật trong bản nháp', enabled.length)];
      if (kind === 'partner') return {stats};
      return {stats, bars: Object.entries(channels).map(([key, label]) =>
        point(label, enabled.filter(({value}) => value.channels?.includes(key)).length)),
      note: 'Một bản nháp có thể được bật cho nhiều kênh.'};
    });
  }
  add('bookings', 'bookings', 'bookings', 'Đặt chỗ', () => loadBookings(request, targets), true);
  add('releases', 'releases', 'release', 'Phát hành', () => loadReleases(request, targets), true);
  add('integrations', 'integrations', 'providers', 'Nguồn kết nối', async () => {
    const {profiles, mappings} = await request(`${api}/providers/overview`);
    return {stats: [point('Tổng nguồn kết nối', profiles.length),
      point('Đang bật', profiles.filter(profile => profile.value.active).length),
      point('Tài nguyên đã ánh xạ', mappings.length)],
      bars: Object.entries(providerStatuses).map(([state, label]) =>
        point(label, profiles.filter(profile => profile.health === state).length))};
  });
  return sections;
}
