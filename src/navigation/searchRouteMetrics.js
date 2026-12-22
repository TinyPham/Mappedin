export function searchWaypoints(role, origin, destination, stops, candidate) {
  if (role === 'destination' && origin) return [origin, ...stops.filter(Boolean), candidate];
  if (role === 'origin' && destination) return [candidate, ...stops.filter(Boolean), destination];
  return null;
}

export function stepDuration(type, metres, text = '') {
  if (!(metres > 0) || type === 'arrive' || type === 'arrival') return 0;
  return /connection|elevator|stair|escalator/i.test(type) || /thang/i.test(text)
    ? Math.round(metres / 0.6) + 20 : Math.round(metres / 1.4);
}

const units = {
  vn:['giây','phút','Chưa rõ thời gian','Chưa có lộ trình','Đang tính…'],
  en:['sec','min','Time unavailable','Route unavailable','Calculating…'],
  zh:['秒','分钟','时间未知','暂无路线','计算中…'],
  ja:['秒','分','時間不明','経路なし','計算中…'],
  ko:['초','분','시간 미정','경로 없음','계산 중…']
};
export function formatRouteMetrics(metres, seconds, lang) {
  const [sec,min,unknown,missing] = units[lang] || units.vn;
  if (!Number.isFinite(metres) || metres < 0) return missing;
  const time = !Number.isFinite(seconds) || seconds < 0 ? unknown :
    seconds < 60 ? Math.ceil(seconds) + ' ' + sec : Math.ceil(seconds / 60) + ' ' + min;
  return Math.round(metres) + ' m · ' + time;
}
export const loadingMetrics = lang => (units[lang] || units.vn)[4];
