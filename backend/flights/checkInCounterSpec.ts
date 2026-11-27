export function normalizeCheckInCounterSpec(spec: string | null | undefined): string | null {
  if (!spec) return null;
  const normalized = spec.replace(/\s+/g, '').replace(/;/g, ',').trim();
  return normalized.length > 0 ? normalized : null;
}

export function parseCheckInCounterSpec(spec: string | null | undefined, maximum = Number.MAX_SAFE_INTEGER): number[] {
  const normalized = normalizeCheckInCounterSpec(spec);
  if (!normalized) return [];

  const values = new Set<number>();

  for (const token of normalized.split(',')) {
    if (!token) continue;
    const dashIndex = token.indexOf('-');
    if (dashIndex >= 0) {
      const startNo = Number(token.slice(0, dashIndex));
      const endNo = Number(token.slice(dashIndex + 1));
      if (!Number.isInteger(startNo) || !Number.isInteger(endNo) || startNo <= 0 || endNo <= 0) continue;
      const low = Math.min(startNo, endNo);
      const high = Math.min(maximum, Math.max(startNo, endNo));
      for (let current = low; current <= high; current += 1) {
        values.add(current);
      }
      continue;
    }

    const singleNo = Number(token);
    if (Number.isInteger(singleNo) && singleNo > 0 && singleNo <= maximum) {
      values.add(singleNo);
    }
  }

  return Array.from(values).sort((a, b) => a - b);
}

/** T1 conventional check-in only: 01-04 of each 14-counter row are SBD. */
export function regularCheckInCounters(island: string, spec: string | null | undefined): number[] {
  const code = String(island || '').trim().toUpperCase();
  if (!/^[A-J]$/.test(code)) return [];
  const capacity = 'AEFJ'.includes(code) ? 14 : 28;
  return parseCheckInCounterSpec(spec, capacity).filter(n => (n - 1) % 14 >= 4);
}

export function pickRandomCheckInCounter(counters: number[], seedText?: string): number | null {
  if (!Array.isArray(counters) || counters.length === 0) return null;
  if (counters.length === 1) return counters[0];

  const seedSource = seedText || counters.join(',');
  let hash = 0;
  for (let i = 0; i < seedSource.length; i += 1) {
    hash = ((hash << 5) - hash) + seedSource.charCodeAt(i);
    hash |= 0;
  }

  const index = Math.abs(hash) % counters.length;
  return counters[index];
}

/** Choose one stable, mapped physical counter for both flight-list and detail APIs. */
export function selectPrimaryMappedCheckIn(
  flight: {FlightId: number | string; CheckInIsland?: string | null; CheckInCounterSpec?: string | null},
  mappings: ReadonlyMap<string, string>
): {counterNo: number; mappedinId: string} | null {
  const island = String(flight.CheckInIsland || '').trim().toUpperCase();
  if (!island) return null;
  const available = regularCheckInCounters(island, flight.CheckInCounterSpec)
    .filter(counterNo => Boolean(mappings.get(`${island}:${counterNo}`)));
  const counterNo = pickRandomCheckInCounter(
    available, `${flight.FlightId}|${island}|${flight.CheckInCounterSpec || ''}`
  );
  if (counterNo == null) return null;
  const mappedinId = mappings.get(`${island}:${counterNo}`);
  return mappedinId ? {counterNo, mappedinId} : null;
}
