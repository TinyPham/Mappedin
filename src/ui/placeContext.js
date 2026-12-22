import {distanceMeters, floorIdOf} from '../navigation/wayfindingSearchRules.js';

const near = {vn:'Gần', vi:'Gần', en:'Near', zh:'靠近', ja:'付近', ko:'근처'};

export function createPlaceContext(objects, getName) {
  const byFloor = new Map(), hints = new Map();
  for (const obj of objects) {
    const name = String(getName(obj) || '').trim();
    const floor = floorIdOf(obj);
    if (!floor || !name) continue;
    if (!byFloor.has(floor)) byFloor.set(floor, new Map());
    const groups = byFloor.get(floor);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(obj);
  }
  for (const groups of byFloor.values()) {
    const candidates = [...groups].filter(([name]) => name.length <= 45 && !/unnamed|không tên|^\d+$|^[sa]_\w+$/i.test(name));
    const landmarks = candidates.filter(([, items]) => items.length === 1);
    for (const [label, items] of groups) {
      if (items.length < 2) continue;
      const collisions = new Map();
      for (const obj of items) {
        let closest = '', limit = 90;
        for (const [name,[landmark]] of landmarks) {
          const distance = distanceMeters(obj,landmark);
          if (distance < limit) { closest = name; limit = distance; }
        }
        if (!closest) continue;
        hints.set(obj, closest);
        if (!collisions.has(closest)) collisions.set(closest, []);
        collisions.get(closest).push(obj);
      }
      for (const [primary, peers] of collisions) {
        if (peers.length < 2) continue;
        // Assign each secondary name only to its clearly nearest peer.
        // A repeated name (e.g. CIP) can still be useful as a secondary cue.
        const best = new Map();
        for (const [name, locations] of candidates) {
          if (name === primary || name === label) continue;
          let owner, first = Infinity, second = Infinity;
          for (const peer of peers) {
            let d = Infinity;
            for (const place of locations) d = Math.min(d, distanceMeters(peer, place));
            if (d < first) { second = first; first = d; owner = peer; }
            else if (d < second) second = d;
          }
          if (first >= 90 || second - first < 5) continue;
          const previous = best.get(owner);
          if (!previous || first < previous.distance) best.set(owner, {name, distance:first});
        }
        for (const [peer, extra] of best) hints.set(peer, primary + ' · ' + extra.name);
      }
    }
  }
  return {
    hint(obj, lang) {
      const closest = hints.get(obj);
      return closest ? (near[lang] || near.vn)+' '+closest : '';
    }
  };
}
