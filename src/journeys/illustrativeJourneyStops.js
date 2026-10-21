// Reference stops for a camera tour, NOT a navigable or security-cleared route.
// Every positioned stop comes from loaded Mappedin objects or configured zone geometry.
const mapTypes = ['space', 'area', 'object', 'point', 'point-of-interest', 'door', 'entrance', 'location'];
const zoneRoles = {
  'domestic-security': 'domestic-security', emigration: 'emigration',
  'international-security-customs': 'international-security',
  immigration: 'immigration', 'arrival-customs': 'arrival-customs',
};
const namedRoles = {
  'boarding-validation': /boarding.pass|kiểm tra thẻ|kiểm soát thẻ/i,
  health: /kiểm dịch|kiểm soát y tế|health.quarantine/i,
  'transfer-desk': /quầy nối chuyến|điểm nối chuyến|transfer.desk|transfer.counter/i,
  'arrival-public': /sảnh đến|arrival.hall|arrival.lobby/i,
  exit: /cửa ra công cộng|lối ra nhà ga|terminal.exit|public.exit/i,
  'domestic-airside': /khu cách ly nội địa|domestic.airside|domestic.departure.lounge/i,
  'international-airside': /khu cách ly quốc tế|international.airside|international.departure.lounge/i,
};

function coordinateOf(value, fallbackFloor) {
  if (!value) return null;
  const floorId = value.floorId || value.floor?.id || fallbackFloor;
  const latitude = Number(value.latitude), longitude = Number(value.longitude);
  return typeof floorId === 'string' && Number.isFinite(latitude) && Number.isFinite(longitude)
    && Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
    ? { latitude, longitude, floorId } : null;
}

function polygonCenter(geometry, floorId) {
  const geo = geometry?.geometry || geometry;
  if (geo?.type === 'Point') return coordinateOf({ longitude: geo.coordinates?.[0], latitude: geo.coordinates?.[1] }, floorId);
  const ring = geo?.type === 'Polygon' ? geo.coordinates?.[0]
    : geo?.type === 'MultiPolygon' ? geo.coordinates?.[0]?.[0] : null;
  if (!Array.isArray(ring) || !ring.length) return null;
  const points = ring.filter(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (!points.length) return null;
  const sum = points.reduce((acc, p) => [acc[0] + p[0], acc[1] + p[1]], [0, 0]);
  return coordinateOf({ longitude: sum[0] / points.length, latitude: sum[1] / points.length }, floorId);
}

function objectCoordinate(object, fallbackFloor) {
  if (!object) return null;
  const floorId = object.floorId || object.floor?.id || fallbackFloor;
  const positions = [object.coordinate, object.anchor, object.center, object.centroid, object.position,
    object.entrances?.[0]?.coordinate, object.navigableNodes?.[0]?.coordinate, object.navigableNodes?.[0]?.anchor];
  for (const position of positions) {
    const coord = coordinateOf(position, position?.floorId || position?.floor?.id || floorId);
    if (coord) return coord;
  }
  return polygonCenter(object.geoJSON, floorId);
}

export function resolveIllustrativeJourneyStops({ mapData, config = {}, steps = [], preferences = {} }) {
  const objects = [];
  for (const type of mapTypes) {
    try { objects.push(...(mapData?.getByType(type) || [])); } catch { /* SDK lacks this object type */ }
  }
  const byId = new Map(objects.filter(object => object?.id).map(object => [object.id, object]));
  const floors = new Set(mapData?.getByType('floor')?.map(floor => floor.id) || []);
  const profile = config.profiles?.[preferences.profileId] || null;
  const arrivalTraffic = preferences.journeyKind === 'transfer'
    ? preferences.transferFrom : preferences.trafficClass;
  const departureTraffic = preferences.journeyKind === 'transfer'
    ? preferences.transferTo : preferences.trafficClass;

  const mapped = (entries, allowed) => {
    for (const entry of entries || []) {
      if (!allowed(entry)) continue;
      const object = byId.get(entry.mappedinId);
      const coordinate = objectCoordinate(object, entry.floorId);
      if (coordinate && floors.has(coordinate.floorId)) return coordinate;
    }
    return null;
  };
  const zone = role => {
    for (const entry of config.zones || []) {
      if (entry.role !== role) continue;
      const coordinate = objectCoordinate(byId.get(entry.id), entry.floorId)
        || polygonCenter(entry.geometry, entry.floorId);
      if (coordinate && floors.has(coordinate.floorId)) return coordinate;
    }
    return null;
  };
  const named = role => {
    const pattern = namedRoles[role];
    if (!pattern) return null;
    for (const object of objects) {
      if (!pattern.test(String(object?.name || ''))) continue;
      const coordinate = objectCoordinate(object);
      if (coordinate && floors.has(coordinate.floorId)) return coordinate;
    }
    return null;
  };
  const resolved = role => {
    if (role === 'checkin') return mapped(config.counters, entry =>
      (!departureTraffic || entry.trafficClass === departureTraffic)
      && (!profile?.openIslands || profile.openIslands.includes(entry.island)));
    if (role === 'departure-gate') return mapped(config.gates, entry =>
      (!departureTraffic || entry.trafficClass === departureTraffic)
      && (!profile?.openGateNos || profile.openGateNos.includes(entry.gateNo)));
    if (role === 'baggage') return mapped(config.belts, entry =>
      !arrivalTraffic || entry.trafficClass === arrivalTraffic);
    if (role === 'transfer-security-customs') return zone(departureTraffic === 'domestic'
      ? 'domestic-security' : 'international-security') || named(role);
    return zone(zoneRoles[role]) || named(role);
  };
  return steps.map(step => ({ role: step.role, coordinate: resolved(step.role) }));
}
