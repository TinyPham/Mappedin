const code = value => String(value || '').toLowerCase().replace(/[\s-]+/g, '');
export function useFastEstimate(count, query, name) {
  const key = code(query);
  return count > 4 && !(/\d/.test(key) && key === code(name));
}
export function refineEstimate(metres) {
  return Number.isFinite(metres) && metres <= 180;
}

export function compareRoutes(query) {
  const key = code(query);
  const exact = row => Boolean(/\d/.test(key) && code(row.name) === key);
  return (a,b) => {
    const validA = Number.isFinite(a.result?.seconds);
    const validB = Number.isFinite(b.result?.seconds);
    if (a.result === null || b.result === null) return Number(a.result === null)-Number(b.result === null);
    if (exact(a) !== exact(b)) return Number(exact(b)) - Number(exact(a));
    if (validA !== validB) return Number(validB) - Number(validA);
    if (!validA) return 0;
    return a.result.seconds - b.result.seconds || a.result.metres - b.result.metres;
  };
}

export function searchWaypoints(role, origin, destination, stops, candidate) {
  if (role === 'destination' && origin) return [origin, ...stops.filter(Boolean), candidate];
  if (role === 'origin' && destination) return [candidate, ...stops.filter(Boolean), destination];
  return null;
}

export function stepDuration(type, metres, connection = null) {
  if (!(metres > 0) || type === 'arrive' || type === 'arrival') return 0;
  return /connection|elevator|stair|escalator/i.test(type) || Boolean(connection)
    ? Math.round(metres / 0.6) + 20 : Math.round(metres / 1.4);
}

const units = {
  vn:['giây','phút','Chưa rõ thời gian','Chưa có lộ trình','Đang tính…'],
  en:['sec','min','Time unavailable','Route unavailable','Calculating…'],
  zh:['秒','分钟','时间未知','暂无路线','计算中…'],
  ja:['秒','分','時間不明','経路なし','計算中…'],
  ko:['초','분','시간 미정','경로 없음','계산 중…']
};
export function formatRouteMetrics(metres, seconds, lang, approximate = false) {
  const [sec,min,unknown,missing] = units[lang] || units.vn;
  if (!Number.isFinite(metres) || metres < 0) return missing;
  const time = !Number.isFinite(seconds) || seconds < 0 ? unknown :
    seconds < 60 ? Math.ceil(seconds) + ' ' + sec : Math.ceil(seconds / 60) + ' ' + min;
  return (approximate ? '≈ ' : '') + Math.round(metres) + ' m · ' + time;
}
export const loadingMetrics = lang => (units[lang] || units.vn)[4];
