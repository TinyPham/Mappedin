const id = /^[\w-]{1,96}$/;
const modes = ['car', 'pedestrian', 'motorcycle'];
const languages = ['vn', 'en', 'zh', 'ko', 'ja'];

export function mobileOrigin(origin) {
  try {
    const url = new URL(origin);
    if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol) ||
        /(^|\.)localhost\.?$|^127\.|^0\.0\.0\.0$|^\[::1?\]$/i.test(url.hostname)) return null;
    return url.origin;
  } catch { return null; }
}

// Only route inputs go into the fragment. Never serialize the kiosk URL or SDK objects.
export function tripFragment(mapId, nodes, accessible, mode) {
  const tokens = nodes.map(node => {
    if (node.id) return node.floor ? node.id + ',' + node.floor : node.id;
    return [node.floor || '', node.latitude, node.longitude].join(',');
  });
  const hash = ['#trip=1', mapId, accessible ? '1' : '0', mode, ...tokens].join('~');
  return parseTrip(hash, mapId) ? hash : null;
}

export function parseTrip(hash, mapId) {
  if (!hash || hash.length > 1200) return null;
  const [version, map, lift, mode, ...tokens] = hash.split('~');
  if (version !== '#trip=1' || map !== mapId || !id.test(map) ||
      !['0','1'].includes(lift) || !modes.includes(mode) ||
      tokens.length < 2 || tokens.length > 7) return null;
  const nodes = [];
  for (const token of tokens) {
    const parts = token.split(',');
    if (parts.length <= 2 && parts.every(value => id.test(value))) {
      nodes.push({id:parts[0], floor:parts[1]});
      continue;
    }
    const [floor, lat, lon] = parts;
    if (parts.length !== 3 || (floor && !id.test(floor)) ||
        ![lat,lon].every(v => /^-?\d{1,3}(\.\d{1,18})?$/.test(v)) ||
        Math.abs(+lat) > 90 || Math.abs(+lon) > 180) return null;
    nodes.push({floor, latitude:+lat, longitude:+lon});
  }
  return {nodes, accessible:lift === '1', mode};
}

export function tripUrl(origin, lang, hash) {
  if (!mobileOrigin(origin) || !languages.includes(lang) || !hash) return null;
  return origin + '/?lang=' + lang + hash;
}
