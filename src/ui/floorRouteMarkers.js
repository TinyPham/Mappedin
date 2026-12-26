import {floorIdOf} from '../navigation/wayfindingSearchRules.js';

const labels = {
  vn: ['Điểm đi', 'Điểm dừng', 'Điểm đến', 'Đang xem'],
  en: ['Start', 'Stop', 'Destination', 'Viewing'],
  zh: ['起点', '途经点', '终点', '当前楼层'],
  ja: ['出発地', '経由地', '目的地', '表示中'],
  ko: ['출발지', '경유지', '목적지', '현재 층']
};

export function floorRouteMarkers(origin, stops, destination) {
  const floors = new Map();
  if (!origin || !destination) return floors;
  function add(node, role, number = null) {
    if (!node) return;
    const id = floorIdOf(node) || floorIdOf(node.coordinate);
    if (!id) return;
    if (!floors.has(id)) floors.set(id, []);
    floors.get(id).push({role, number});
  }
  add(origin, 'origin');
  stops.forEach((stop, index) => add(stop, 'stop', index + 1));
  add(destination, 'destination');
  return floors;
}

const icons = {
  origin: '<circle cx="12" cy="12" r="8" fill="currentColor"/><circle cx="12" cy="12" r="3" fill="white"/>',
  destination: '<path d="M5 21V3" stroke="#924d06" stroke-width="2" stroke-linecap="round"/><path d="M6 3h15l-4 6 4 6H6Z" fill="#f59e0b" stroke="#af5904" stroke-linejoin="round"/>',
  current: '<path d="m5 12 4 4L19 6" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>'
};

export function renderFloorRouteMarkers(menu, floors, lang) {
  if (!menu) return;
  const [origin, stop, destination, current] = labels[lang] || labels.en;
  const names = {origin, stop, destination, current};
  const active = [...menu.children].some(item => floors.has(item.dataset.floorId));
  menu.classList.toggle('has-route', active);
  for (const item of menu.children) {
    item.querySelector('.floor-route-marks')?.remove();
    item.removeAttribute('aria-label');
    if (!active) continue;
    const marks = [...(floors.get(item.dataset.floorId) || [])];
    if (item.classList.contains('custom-active')) marks.push({role:'current'});
    if (!marks.length) continue;
    const group = document.createElement('span');
    group.className = 'floor-route-marks';
    group.setAttribute('aria-hidden', 'true');
    const description = [item.textContent];
    for (const {role, number} of marks) {
      const badge = document.createElement('span');
      badge.className = 'floor-mark-' + role;
      badge.title = names[role] + (number ? ' ' + number : '');
      description.push(badge.title);
      if (role === 'stop') badge.textContent = String(number);
      else badge.innerHTML = '<svg width="19" height="19" viewBox="0 0 24 24">' + icons[role] + '</svg>';
      group.append(badge);
    }
    item.setAttribute('aria-label', description.join(', '));
    item.append(group);
  }
}
