import {createJourneyMapLayers} from '../navigation/journeyMapLayers.js';

const BASEMAPS = {
  street:'Đường phố Mappedin',
  satellite:'Ảnh vệ tinh',
  terrain:'Địa hình (đổ bóng)',
};
const FLOW_LABELS = [
  'Đường đóng', 'Dưới 15% tốc độ thông thoáng', 'Từ 15% đến dưới 35% tốc độ thông thoáng',
  'Từ 35% đến dưới 75% tốc độ thông thoáng', 'Từ 75% tốc độ thông thoáng trở lên',
];
function failureText(error) {
  switch (error?.code) {
    case 'missing-key': return 'Chưa có khóa TomTom cho lớp này.';
    case 'unauthorized': return 'Khóa TomTom không được cấp quyền cho lớp này.';
    case 'native-map-unsupported': return 'Bản đồ hiện tại chưa hỗ trợ lớp bổ sung.';
    case 'fetch-unavailable': return 'Trình duyệt chưa hỗ trợ tải lớp bản đồ.';
    case 'timeout': return 'Hết thời gian tải. Bạn có thể thử lại.';
    case 'invalid-tile': return 'Dịch vụ chưa trả về ô bản đồ hợp lệ.';
    default: return error?.httpStatus === 429
      ? 'Dịch vụ đang giới hạn lượt tải. Hãy thử lại sau.'
      : 'Chưa tải được lớp dữ liệu. Kiểm tra kết nối hoặc thử lại.';
  }
}

/**
 * Mount once in the parent's directions-tab-content host; dispose before teardown.
 * Owns only its appended section and createJourneyMapLayers instance. Attribution
 * stays outside the collapsible details and supplements existing native credits.
 * fetchImpl/decodeImageImpl/requestTimeoutMs/beforeLayerId are optional passthroughs.
 */
export function installJourneyLayerControls({
  mapView, apiKey='', host, fetchImpl=globalThis.fetch?.bind(globalThis),
  decodeImageImpl=globalThis.createImageBitmap?.bind(globalThis), requestTimeoutMs, beforeLayerId,
} = {}) {
  const doc = host?.ownerDocument;
  if (!doc?.createElement || typeof host.append !== 'function') {
    throw new TypeError('Journey layer controls require a DOM host');
  }
  let disposed = false;
  const bindings = [];
  function element(tag, text, className) {
    const node = doc.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function bind(node, event, handler) {
    node.addEventListener(event, handler);
    bindings.push(() => node.removeEventListener(event, handler));
  }
  const root = element('section', '', 'journey-layer-controls');
  root.setAttribute('aria-label', 'Lớp bản đồ');
  const details = element('details', '', 'journey-layer-details');
  const summary = element('summary', 'Nền bản đồ và giao thông');
  const basemapLabel = element('label', 'Nền bản đồ ');
  const select = element('select');
  select.name = 'journey-basemap';
  select.setAttribute('data-journey-basemap', '');
  for (const [value, label] of Object.entries(BASEMAPS)) {
    const option = element('option', label); option.value = value; select.append(option);
  }
  select.style.width = '100%';
  basemapLabel.append(select);
  const terrainNote = element('small', 'Địa hình dùng đổ bóng địa hình trên nền đường phố; không thay đổi độ cao 3D.');
  const trafficLabel = element('label');
  trafficLabel.style.display = 'block';
  const traffic = element('input'); traffic.type = 'checkbox'; traffic.name = 'journey-traffic';
  traffic.setAttribute('data-journey-traffic', '');
  trafficLabel.append(traffic, element('span', ' Hiển thị lưu lượng giao thông TomTom'));
  const status = element('div', '', 'journey-layer-status');
  status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite'); status.setAttribute('aria-atomic', 'true');
  const basemapStatus = element('p'), trafficStatus = element('p'); status.append(basemapStatus, trafficStatus);
  const retryBasemap = element('button', 'Thử lại nền bản đồ'); retryBasemap.type = 'button';
  const retryTraffic = element('button', 'Thử lại giao thông'); retryTraffic.type = 'button';
  const legend = element('div', '', 'journey-traffic-legend');
  legend.setAttribute('data-journey-traffic-legend', '');
  legend.setAttribute('aria-label', 'Chú giải lưu lượng giao thông TomTom');
  // Outside details; avoid "attribution" in classes because the parent currently
  // hides every element matching [class*="attribution"] on a periodic timer.
  const credits = element('p', '', 'journey-layer-credits');
  details.append(summary, basemapLabel, terrainNote, trafficLabel, status, retryBasemap, retryTraffic, legend);
  root.append(details, credits); host.append(root);

  function render(state) {
    if (disposed) return;
    select.value = state.basemapStatus === 'unavailable' ? state.basemap : state.requestedBasemap;
    traffic.checked = state.trafficRequested && state.trafficStatus !== 'unavailable';
    select.setAttribute('aria-busy', String(state.basemapStatus === 'checking'));
    traffic.setAttribute('aria-busy', String(state.trafficStatus === 'checking'));
    if (state.basemapStatus === 'checking') {
      basemapStatus.textContent = `Đang kiểm tra ${BASEMAPS[state.requestedBasemap].toLowerCase()}… Nền đường phố Mappedin vẫn dùng được.`;
    } else if (state.basemapStatus === 'waiting') {
      basemapStatus.textContent = 'Đang chờ bản đồ ngoài trời tải xong để hiển thị nền đã chọn.';
    } else if (state.basemapStatus === 'unavailable') {
      basemapStatus.textContent = `${failureText(state.basemapError)} Đang dùng đường phố Mappedin.`;
    } else {
      basemapStatus.textContent = `Đang hiển thị: ${BASEMAPS[state.basemap]}.`;
    }
    if (state.trafficStatus === 'checking') trafficStatus.textContent = 'Đang kiểm tra dữ liệu lưu lượng giao thông TomTom…';
    else if (state.trafficStatus === 'waiting') trafficStatus.textContent = 'Đang chờ bản đồ tải xong để hiển thị giao thông.';
    else if (state.trafficStatus === 'unavailable') trafficStatus.textContent = `${failureText(state.trafficError)} Không có dữ liệu giao thông để hiển thị.`;
    else if (state.trafficEnabled) trafficStatus.textContent = 'Đang hiển thị lưu lượng TomTom trên các đoạn đường có dữ liệu.';
    else trafficStatus.textContent = 'Giao thông đang tắt; chưa hiển thị dữ liệu.';
    retryBasemap.hidden = state.basemapStatus !== 'unavailable';
    retryTraffic.hidden = state.trafficStatus !== 'unavailable';
    legend.hidden = !state.trafficLegend;
    legend.replaceChildren();
    if (state.trafficLegend) {
      legend.append(element('p', 'Tốc độ hiện tại so với tốc độ thông thoáng (TomTom)'));
      const list = element('ul');
      for (const [index, entry] of state.trafficLegend.entries.entries()) {
        const row = element('li'), swatch = element('span');
        swatch.setAttribute('aria-hidden', 'true');
        Object.assign(swatch.style, {display:'inline-block', width:'1rem', height:'0.65rem', marginInlineEnd:'0.4rem', backgroundColor:entry.color});
        if (entry.dashColor) swatch.style.borderTop = `2px dashed ${entry.dashColor}`;
        row.append(swatch, element('span', FLOW_LABELS[index])); list.append(row);
      }
      legend.append(list, element('p', 'Đường không có màu: chưa có dữ liệu hoặc chưa rõ vùng phủ; không đồng nghĩa đường thông thoáng.'));
    }
    credits.hidden = state.attributions.length === 0;
    credits.replaceChildren();
    if (state.attributions.length) {
      credits.append(element('span', 'Nguồn lớp bổ sung: '));
      for (const attribution of state.attributions) {
        const link = element('a', attribution.text); link.href = attribution.url;
        link.style.marginInlineEnd = '0.5rem'; credits.append(link);
      }
    }
  }
  const controller = createJourneyMapLayers({mapView, apiKey, fetchImpl, decodeImageImpl, requestTimeoutMs, beforeLayerId, onStatus:render});
  bind(select, 'change', () => {
    if (Object.hasOwn(BASEMAPS, select.value)) void controller.setBasemap(select.value);
  });
  bind(traffic, 'change', () => {void controller.setTrafficEnabled(traffic.checked);});
  bind(retryBasemap, 'click', () => {void controller.setBasemap(controller.getState().requestedBasemap);});
  bind(retryTraffic, 'click', () => {void controller.setTrafficEnabled(true);});
  return Object.freeze({
    getState:controller.getState,
    refresh:controller.refresh,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const unbind of bindings) unbind();
      controller.dispose(); root.remove();
    },
  });
}
