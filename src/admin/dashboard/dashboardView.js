const number = new Intl.NumberFormat('vi-VN');
const updatedTime = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short' });
const channels = [['all', 'Tất cả'], ['web', 'Website'], ['kiosk', 'Kiosk'], ['mobile', 'Ứng dụng di động']];
const headlineSections = new Set(['kiosks', 'locations', 'places', 'models', 'services', 'campaigns', 'bookings']);
const featuredSections = ['kiosks', 'places', 'services', 'locations', 'models', 'bookings', 'releases'];
const detailGroups = [
  { title: 'Bản đồ và thiết bị', sections: new Set(['locations', 'places', 'categories', 'floors', 'models', 'assets', 'kiosks']) },
  { title: 'Nội dung và dịch vụ', sections: new Set(['services', 'partners', 'campaigns', 'bookings', 'integrations', 'runtime-settings']) },
  { title: 'Phát hành và quản trị', sections: null }
];
const chartColors = [
  ['#1669c3', '#5ab4f4'], ['#008276', '#42d8c3'], ['#a45516', '#f9bf64'],
  ['#6348b2', '#ae98e9'], ['#b44366', '#ed91a5'], ['#466c2d', '#9dc56b']
];

function element(parent, tag, text, className) {
  const node = parent.ownerDocument.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  parent.append(node);
  return node;
}

function choice(parent, label, value, options) {
  const wrapper = element(parent, 'label');
  element(wrapper, 'span', label);
  const select = element(wrapper, 'select');
  for (const [key, name] of options) element(select, 'option', name).value = key;
  select.value = value;
  return select;
}

function dataTable(host, rows, label = 'Xem dữ liệu biểu đồ') {
  const data = element(host, 'details', undefined, 'dashboard-chart-data');
  element(data, 'summary', label);
  const table = element(data, 'table');
  const header = element(element(table, 'thead'), 'tr');
  element(header, 'th', 'Nhóm').scope = 'col';
  element(header, 'th', 'Số lượng').scope = 'col';
  const body = element(table, 'tbody');
  for (const row of rows) {
    const line = element(body, 'tr');
    element(line, 'td', row.label);
    element(line, 'td', number.format(row.value));
  }
}

function setChartColor(node, index) {
  const [color, highlight] = chartColors[index % chartColors.length];
  node.style.setProperty('--chart-color', color);
  node.style.setProperty('--chart-highlight', highlight);
}

function horizontalChart(host, rows) {
  const maximum = Math.max(1, ...rows.map(row => row.value));
  const list = element(host, 'ul', undefined, 'dashboard-bars');
  for (const [index, row] of rows.entries()) {
    const item = element(list, 'li');
    setChartColor(item, index);
    element(item, 'span', row.label, 'dashboard-bar-label');
    element(item, 'strong', number.format(row.value));
    const track = element(item, 'span', undefined, 'dashboard-bar-track');
    track.setAttribute('aria-hidden', 'true');
    element(track, 'span').style.setProperty('--bar-size', `${(row.value / maximum) * 100}%`);
  }
}

function donutChart(host, rows) {
  const total = rows.reduce((sum, row) => sum + row.value, 0);
  const chart = element(host, 'div', undefined, 'dashboard-donut');
  const ring = element(chart, 'div', undefined, 'dashboard-donut-ring');
  ring.setAttribute('aria-hidden', 'true');
  const center = element(ring, 'div');
  element(center, 'strong', number.format(total));
  element(center, 'span', 'Tổng');
  if (total > 0) {
    let cumulative = 0;
    const segments = rows.flatMap(({value}, index) => {
      if (value === 0) return [];
      const start = cumulative;
      cumulative += value;
      const color = chartColors[index % chartColors.length][0];
      return [`${color} ${start / total}turn ${cumulative / total}turn`];
    });
    ring.style.setProperty('--donut-fill', `conic-gradient(${segments.join(', ')})`);
  }
  const legend = element(chart, 'ul', undefined, 'dashboard-donut-legend');
  for (const [index, row] of rows.entries()) {
    const entry = element(legend, 'li');
    setChartColor(entry, index);
    element(entry, 'span', row.label);
    element(entry, 'strong', number.format(row.value));
  }
}

function columnsChart(host, rows, shape) {
  const visible = rows.slice(0, 5);
  const maximum = Math.max(1, ...visible.map(row => row.value));
  const chart = element(host, 'ul', undefined, `dashboard-columns dashboard-columns--${shape}`);
  for (const [index, row] of visible.entries()) {
    const item = element(chart, 'li');
    setChartColor(item, index);
    element(item, 'strong', number.format(row.value));
    const slot = element(item, 'div', undefined, 'dashboard-column-slot');
    slot.setAttribute('aria-hidden', 'true');
    if (row.value > 0) element(slot, 'span').style.setProperty('--bar-size', `${(row.value / maximum) * 100}%`);
    const label = element(item, 'span', row.label, 'dashboard-column-label');
    label.title = row.label;
  }
  if (rows.length > visible.length) dataTable(host, rows, 'Xem tất cả nhóm');
}

function dailyChart(host, rows) {
  const maximum = Math.max(1, ...rows.map(row => row.value));
  const scale = element(host, 'div', undefined, 'dashboard-trend-scale');
  scale.setAttribute('aria-hidden', 'true');
  element(scale, 'span', number.format(maximum));
  element(scale, 'span', '0');
  const columns = element(scale, 'div', undefined, 'dashboard-trend');
  for (const row of rows) {
    const column = element(columns, 'div', undefined, 'dashboard-trend-column');
    column.title = `${row.label} · ${number.format(row.value)}`;
    element(column, 'span').style.setProperty('--bar-size', `${(row.value / maximum) * 100}%`);
  }
  const ticks = element(host, 'div', undefined, 'dashboard-trend-ticks');
  ticks.setAttribute('aria-hidden', 'true');
  element(ticks, 'span', rows[0].label);
  if (rows.length > 1) element(ticks, 'span', rows.at(-1).label);
  dataTable(host, rows);
}

function renderResult(host, id, { stats, bars, trend, distribution, note }, hasHeadline) {
  host.replaceChildren();
  const showDonutOnly = id === 'kiosks' && distribution?.length;
  const omitTotal = bars?.length && (id === 'bookings' || (hasHeadline && stats.length > 1));
  const visibleStats = showDonutOnly ? [] : omitTotal ? stats.slice(1) : stats;
  if (visibleStats.length) {
    const values = element(host, 'dl', undefined, 'dashboard-stat-list');
    for (const { label, value } of visibleStats) {
      const item = element(values, 'div');
      element(item, 'dt', label);
      element(item, 'dd', typeof value === 'number' ? number.format(value) : value);
    }
  }
  if (trend?.length && bars?.length) {
    const charts = element(host, 'div', undefined, 'dashboard-charts');
    const daily = element(charts, 'div');
    const types = element(charts, 'div');
    element(daily, 'h4', 'Theo ngày');
    element(types, 'h4', 'Theo loại tương tác');
    dailyChart(daily, trend);
    const top = bars.filter(row => row.value > 0).sort((a, b) => b.value - a.value);
    if (top.length) horizontalChart(types, top.slice(0, 4));
    else element(types, 'p', 'Chưa có lượt tương tác trong kỳ.', 'dashboard-card-note');
    if (top.length > 4) dataTable(types, bars, 'Xem đủ loại tương tác');
  } else if (trend?.length) dailyChart(host, trend);
  else if (distribution?.length) {
    donutChart(host, distribution);
    if (bars?.length) dataTable(host, bars, 'Xem phân bố theo tầng');
  } else if (bars?.length) {
    if (id === 'bookings') donutChart(host, bars);
    else if (['places', 'locations', 'models'].includes(id)) columnsChart(host, bars, 'cylinder');
    else if (['services', 'campaigns'].includes(id)) columnsChart(host, bars, 'cone');
    else {
      horizontalChart(host, bars.slice(0, 5));
      if (bars.length > 5) dataTable(host, bars, 'Xem tất cả nhóm');
    }
  }
  if (note) element(host, 'p', note, 'dashboard-card-note');
}

/**
 * @param {{
 *   root: HTMLElement,
 *   getSections: (filters: {days: number, channel: 'all' | 'web' | 'kiosk' | 'mobile', signal: AbortSignal}) => import('./v3Overview.js').OverviewSection[],
 *   refreshBase: () => Promise<void>
 * }} options
 */
export function createDashboardView({ root, getSections, refreshBase }) {
  let generation = 0;
  let controller;
  let metricsController;
  let days = 30;
  let channel = 'all';

  function invalidate(resetFilters = false) {
    generation++;
    controller?.abort();
    metricsController?.abort();
    root.replaceChildren();
    if (resetFilters) {
      days = 30;
      channel = 'all';
    }
  }

  async function load(section, host, signal, hasHeadline = false) {
    host.setAttribute('aria-busy', 'true');
    host.replaceChildren();
    element(host, 'p', 'Đang tải dữ liệu…', 'dashboard-card-note');
    try {
      const result = await section.load();
      if (!signal.aborted) {
        renderResult(host, section.id, result, hasHeadline);
        return result;
      }
    } catch {
      if (!signal.aborted) {
        host.replaceChildren();
        element(host, 'p', 'Không tải được dữ liệu mục này.', 'dashboard-card-note');
      }
    } finally {
      if (!signal.aborted) host.removeAttribute('aria-busy');
    }
  }

  async function open(refresh = false) {
    invalidate();
    const token = generation;
    controller = new AbortController();
    const { signal } = controller;
    const toolbar = element(root, 'div', undefined, 'dashboard-toolbar');
    const heading = element(toolbar, 'div');
    element(heading, 'h2', 'Bản đồ LTIA');
    const status = element(heading, 'p', 'Đang tổng hợp dữ liệu…');
    status.setAttribute('role', 'status');
    const reload = element(toolbar, 'button', 'Tải lại tổng quan', 'secondary-button compact');
    reload.type = 'button';
    reload.disabled = true;
    reload.addEventListener('click', () => void open(true));
    if (refresh) await refreshBase();
    if (generation !== token) return;

    const sections = getSections({ days, channel, signal });
    const byId = new Map(sections.map(section => [section.id, section]));
    const featured = [...new Set([...featuredSections, ...byId.keys()])]
      .filter(id => id !== 'metrics' && byId.has(id)).slice(0, 3);
    if (byId.has('metrics')) featured.unshift('metrics');
    const featuredIds = new Set(featured);
    const headlines = sections.filter(({id}) => headlineSections.has(id));
    const quickValues = new Map();
    const cards = new Map();
    if (headlines.length) {
      const summary = element(root, 'nav', undefined, 'dashboard-headlines');
      summary.setAttribute('aria-label', 'Chỉ số chính');
      for (const {id, title} of headlines) {
        const link = element(summary, 'a');
        link.href = `#dashboard-${id}`;
        element(link, 'span', ['services', 'campaigns'].includes(id) ? `${title} (nháp)` : title);
        link.addEventListener('click', event => {
          const card = cards.get(id);
          if (!card) return;
          event.preventDefault();
          const group = card.closest('.dashboard-detail-group');
          if (group) group.open = true;
          card.scrollIntoView({block: 'start'});
          card.focus({preventScroll: true});
        });
        quickValues.set(id, element(link, 'strong', '—'));
      }
    }
    const metricsHost = byId.has('metrics') ? element(root, 'div', undefined, 'dashboard-metrics-host') : null;
    const grid = element(root, 'div', undefined, 'dashboard-grid');
    const jobs = [];
    function mountCard(section, parent, deferred = null) {
      const { id, title, href } = section;
      const isMetrics = id === 'metrics';
      const card = element(parent, 'article', undefined, isMetrics ? 'panel-card dashboard-card dashboard-metrics' : 'panel-card dashboard-card');
      card.id = `dashboard-${id}`;
      card.tabIndex = -1;
      cards.set(id, card);
      const header = element(card, 'header', undefined, 'dashboard-card-header');
      element(header, 'h3', title);
      let detailLink;
      if (href) {
        detailLink = element(header, 'a', 'Xem chi tiết');
        detailLink.href = href;
        detailLink.setAttribute('aria-label', `Xem chi tiết ${title}`);
      }
      if (isMetrics) {
        const filters = element(card, 'div', undefined, 'dashboard-filters');
        const period = choice(filters, 'Khoảng thời gian', String(days), [['7', '7 ngày'], ['14', '14 ngày'], ['30', '30 ngày']]);
        const scope = choice(filters, 'Kênh tương tác', channel, channels);
        const host = element(card, 'div');
        const update = () => {
          metricsController?.abort();
          metricsController = new AbortController();
          const metricSignal = metricsController.signal;
          const metric = getSections({ days, channel, signal: metricSignal }).find(item => item.id === id);
          if (detailLink && metric?.href) detailLink.href = metric.href;
          if (metric) return load(metric, host, metricSignal);
        };
        period.addEventListener('change', () => { days = Number(period.value); void update(); });
        scope.addEventListener('change', () => { channel = scope.value; void update(); });
        jobs.push(update());
      } else {
        const host = element(card, 'div');
        const loadCard = async () => {
          const result = await load(section, host, signal, !deferred && quickValues.has(id));
          const metric = result?.stats[0];
          const display = quickValues.get(id);
          if (typeof metric?.value === 'number' && display) {
            display.textContent = number.format(metric.value);
            display.setAttribute('aria-label', `${metric.label} ${number.format(metric.value)}`);
          }
        };
        if (deferred && !quickValues.has(id)) deferred.push(loadCard);
        else jobs.push(loadCard());
      }
    }
    for (const id of featured) mountCard(byId.get(id), id === 'metrics' ? metricsHost : grid);
    const groupedIds = new Set([...detailGroups[0].sections, ...detailGroups[1].sections]);
    const rest = sections.filter(({id}) => !featuredIds.has(id));
    for (const definition of detailGroups) {
      const matches = rest.filter(({id}) => definition.sections ? definition.sections.has(id) : !groupedIds.has(id));
      if (!matches.length) continue;
      const group = element(root, 'details', undefined, 'dashboard-detail-group');
      element(group, 'summary', definition.title);
      const content = element(group, 'div', undefined, 'dashboard-grid');
      const deferred = [];
      for (const section of matches) mountCard(section, content, deferred);
      group.addEventListener('toggle', () => {
        if (group.open && generation === token) {
          for (const start of deferred.splice(0)) void start();
        }
      });
    }
    if (!sections.length) element(grid, 'p', 'Chưa có dữ liệu tổng quan cho tài khoản này.', 'dashboard-card-note');
    await Promise.all(jobs);
    if (generation !== token) return;
    status.textContent = `Cập nhật ${updatedTime.format(new Date())}`;
    reload.disabled = false;
  }

  return { open, invalidate };
}
