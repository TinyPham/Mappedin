import type {Express} from 'express';
import {inflateSync} from 'node:zlib';

interface TileOptions {
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  queueTimeoutMs?: number;
  retryDelayMs?: number;
  cacheMaxBytes?: number;
  cacheTtlMs?: number;
  now?: () => number;
}

const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_TILE_BYTES = 2 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
type Tile = {body: Buffer; expires: number};
type TileJob = {controller: AbortController; subscribers: number; promise: Promise<Tile>};

class TileError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryable = false,
    readonly retryAfter?: number) { super(code); }
}
const cancelled = () => new TileError(499, 'TILE_CANCELLED');

function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(cancelled()); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, ms);
    signal.addEventListener('abort', abort, {once: true});
  });
}

function coordinates(params: Record<string, string>): string | null {
  const values = [params.z, params.x, params.y];
  if (!values.every(value => typeof value === 'string' && /^(0|[1-9]\d{0,6})$/.test(value))) return null;
  const [z, x, y] = values.map(Number);
  return z <= 22 && x < 2 ** z && y < 2 ** z ? `${z}/${x}/${y}` : null;
}

// Bound both encoded and decoded data before serving/caching a 512px raster.
function validPng(body: Buffer): boolean {
  if (!body.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  let offset = 8, bitDepth = 0, channels = 0, color = 0, interlace = 0, palette = false;
  const data: Buffer[] = [];
  while (offset + 12 <= body.length) {
    const size = body.readUInt32BE(offset), end = offset + 12 + size;
    if (end > body.length) return false;
    const type = body.toString('ascii', offset + 4, offset + 8);
    if (offset === 8 && (type !== 'IHDR' || size !== 13 ||
      body.readUInt32BE(offset + 8) !== 512 || body.readUInt32BE(offset + 12) !== 512)) return false;
    if (type === 'IHDR') {
      if (offset !== 8) return false;
      bitDepth = body[offset + 16]; color = body[offset + 17]; interlace = body[offset + 20];
      const depths: Record<number, number[]> = {0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16]};
      if (!depths[color]?.includes(bitDepth) || body[offset + 18] !== 0 || body[offset + 19] !== 0 || interlace > 1) return false;
      channels = ({0: 1, 2: 3, 3: 1, 4: 2, 6: 4} as Record<number, number>)[color];
    }
    let crc = 0xffffffff;
    for (let i = offset + 4; i < end - 4; i++) {
      crc ^= body[i];
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    if (((crc ^ 0xffffffff) >>> 0) !== body.readUInt32BE(end - 4)) return false;
    if (type === 'PLTE') {
      if (data.length || !size || size % 3 || size > 768 || (color === 3 && size / 3 > 2 ** bitDepth)) return false;
      palette = true;
    }
    if (type === 'IDAT') data.push(body.subarray(offset + 8, end - 4));
    if (type === 'IEND') {
      if (size !== 0 || !data.length || end !== body.length || (color === 3 && !palette)) return false;
      try {
        const decoded = inflateSync(Buffer.concat(data), {maxOutputLength: 3 * 1024 * 1024});
        // Adam7 images have seven smaller scanline sets; each starts with a filter byte.
        const passes = interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8],
          [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
        let position = 0;
        for (const [x, y, dx, dy] of passes) {
          const width = Math.ceil((512 - x) / dx), height = Math.ceil((512 - y) / dy);
          const rowBytes = Math.ceil(width * channels * bitDepth / 8) + 1;
          for (let row = 0; row < height; row++) {
            if (position >= decoded.length || decoded[position] > 4) return false;
            position += rowBytes;
          }
        }
        return position === decoded.length;
      } catch { return false; }
    }
    offset = end;
  }
  return false;
}

function freshness(headers: Headers, now: number, capMs: number): number {
  const control = headers.get('cache-control') || '';
  if (/(?:^|,)\s*(no-store|no-cache|private)\b/i.test(control)) return 0;
  const ages = [...control.matchAll(/(?:^|,)\s*max-age\s*=\s*"?(\d+)"?\s*(?=,|$)/gi)];
  if (ages.length !== 1) return 0;
  const maxAge = Number(ages[0][1]);
  const shared = [...control.matchAll(/(?:^|,)\s*s-maxage\s*=\s*"?(\d+)"?\s*(?=,|$)/gi)];
  if (shared.length > 1) return 0;
  const seconds = Math.min(maxAge, shared.length ? Number(shared[0][1]) : maxAge);
  const ageHeader = headers.get('age');
  if (ageHeader !== null && !/^\d+$/.test(ageHeader)) return 0;
  const age = Number(ageHeader || 0) * 1000;
  const date = Date.parse(headers.get('date') || '');
  const elapsed = Math.max(age, Number.isFinite(date) ? now - date : 0, 0);
  return Math.max(0, Math.min(capMs, seconds * 1000 - elapsed));
}

async function readPng(response: Response, signal: AbortSignal): Promise<Buffer> {
  const length = Number(response.headers.get('content-length'));
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'image/png' ||
    length > MAX_TILE_BYTES || !response.body) {
    await response.body?.cancel();
    throw new TileError(502, 'INVALID_TILE');
  }
  const reader = response.body.getReader(), chunks: Buffer[] = [];
  let bytes = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, {once: true});
  try {
    if (signal.aborted) throw new TileError(504, 'TILE_TIMEOUT', true);
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_TILE_BYTES) { await reader.cancel(); throw new TileError(502, 'INVALID_TILE'); }
      chunks.push(Buffer.from(value));
    }
    const body = Buffer.concat(chunks, bytes);
    if (!validPng(body)) throw new TileError(502, 'INVALID_TILE');
    return body;
  } finally {
    signal.removeEventListener('abort', cancel); reader.releaseLock();
  }
}

/** Fixed basic/main 512px tiles only. One instance owns the queue/cache for the app. */
export function registerTomtomTileRoutes(app: Express, options: TileOptions = {}) {
  const apiKey = options.apiKey === undefined
    ? (process.env.TOMTOM_API_KEY?.trim() || process.env.VITE_TOMTOM_API_KEY?.trim() || '')
    : options.apiKey.trim();
  const fetchImpl = options.fetchImpl || fetch, now = options.now || Date.now;
  const bounded = (value: number | undefined, fallback: number, min: number, max: number) =>
    Number.isFinite(value) ? Math.min(max, Math.max(min, value!)) : fallback;
  const timeoutMs = bounded(options.timeoutMs, 10000, 1, 10000);
  // A viewport commonly needs 13–20 tiles (four or five waves at concurrency 4).
  // This deadline bounds queueing separately from the upstream attempt deadline.
  const queueTimeoutMs = bounded(options.queueTimeoutMs, 60000, 1, 60000);
  const retryDelayMs = bounded(options.retryDelayMs, 150, 0, 1000);
  const cacheLimit = bounded(options.cacheMaxBytes, MAX_CACHE_BYTES, 0, MAX_CACHE_BYTES);
  const ttlMs = bounded(options.cacheTtlMs, 3600000, 0, 3600000);
  const cache = new Map<string, Tile>(), inflight = new Map<string, TileJob>();
  let cacheBytes = 0, active = 0;
  const queue: Array<() => void> = [];

  function acquire(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(cancelled());
    if (active < 4) { active++; return Promise.resolve(); }
    if (queue.length >= 64) return Promise.reject(new TileError(503, 'TILE_RELAY_BUSY', false, 1));
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); };
      const grant = () => { cleanup(); resolve(); };
      const fail = (error: TileError) => {
        const index = queue.indexOf(grant);
        if (index < 0) return;
        queue.splice(index, 1); cleanup(); reject(error);
      };
      const abort = () => fail(cancelled());
      const timer = setTimeout(() => fail(new TileError(503, 'TILE_RELAY_BUSY', false, 1)), queueTimeoutMs);
      queue.push(grant);
      signal.addEventListener('abort', abort, {once: true});
    });
  }
  function release() {
    const next = queue.shift();
    if (next) next(); else active--;
  }
  function remove(key: string) {
    const entry = cache.get(key);
    if (entry) { cacheBytes -= entry.body.length; cache.delete(key); }
  }
  function remember(key: string, entry: Tile) {
    for (const [id, value] of cache) if (value.expires <= now()) remove(id);
    if (entry.expires <= now() || entry.body.length > cacheLimit) return;
    remove(key);
    while (cacheBytes + entry.body.length > cacheLimit) remove(cache.keys().next().value!);
    cache.set(key, entry); cacheBytes += entry.body.length;
  }

  async function attempt(key: string, signal: AbortSignal): Promise<Tile> {
    if (signal.aborted) throw cancelled();
    const controller = new AbortController(), started = now();
    let timer: ReturnType<typeof setTimeout>;
    let abort: () => void;
    const cancellation = new Promise<never>((_resolve, reject) => {
      abort = () => { reject(cancelled()); controller.abort(); };
      signal.addEventListener('abort', abort, {once: true});
    });
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new TileError(504, 'TILE_TIMEOUT', true)); controller.abort();
      }, timeoutMs);
    });
    const work = async () => {
      const url = new URL(`https://api.tomtom.com/map/1/tile/basic/main/${key}.png`);
      url.searchParams.set('key', apiKey); url.searchParams.set('tileSize', '512');
      const response = await fetchImpl(url, {method: 'GET', redirect: 'error',
        headers: {accept: 'image/png'}, signal: controller.signal});
      if (response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 404) throw new TileError(404, 'TILE_NOT_FOUND');
        if (response.status === 429) {
          const raw = response.headers.get('retry-after') || '';
          const seconds = /^\d+$/.test(raw) ? Number(raw) : Math.ceil((Date.parse(raw) - now()) / 1000);
          const retryAfter = Number.isFinite(seconds) ? Math.max(1, Math.min(60, seconds)) : 1;
          throw new TileError(429, 'TILE_RATE_LIMITED', retryAfter <= 2, retryAfter);
        }
        throw new TileError(502, 'TILE_UPSTREAM_ERROR', response.status === 408 || response.status >= 500);
      }
      const expires = started + freshness(response.headers, started, ttlMs);
      return {body: await readPng(response, controller.signal), expires};
    };
    try { return await Promise.race([work(), deadline, cancellation]); }
    catch (error) {
      if (error instanceof TileError) throw error;
      throw new TileError(502, 'TILE_UPSTREAM_ERROR', true);
    } finally { clearTimeout(timer!); signal.removeEventListener('abort', abort!); }
  }
  async function load(key: string, signal: AbortSignal): Promise<Tile> {
    await acquire(signal);
    try {
      for (let retry = 0; ; retry++) {
        try {
          const tile = await attempt(key, signal);
          if (signal.aborted) throw cancelled();
          remember(key, tile); return tile;
        }
        catch (error) {
          if (!(error instanceof TileError) || !error.retryable || retry === 1) throw error;
          const delay = Math.max(retryDelayMs, (error.retryAfter || 0) * 1000);
          if (delay) await pause(delay, signal);
        }
      }
    } finally { release(); }
  }
  function getTile(key: string, signal: AbortSignal): Promise<Tile> {
    if (signal.aborted) return Promise.reject(cancelled());
    const entry = cache.get(key);
    if (entry) {
      if (entry.expires > now()) { cache.delete(key); cache.set(key, entry); return Promise.resolve(entry); }
      remove(key);
    }
    let job = inflight.get(key);
    if (!job) {
      const controller = new AbortController();
      job = {controller, subscribers: 0, promise: undefined!};
      const created = job;
      created.promise = load(key, controller.signal).finally(() => {
        // A cancelled job can already have been replaced by a fresh subscriber.
        if (inflight.get(key) === created) inflight.delete(key);
      });
      inflight.set(key, created);
    }
    const current = job;
    current.subscribers++;
    return new Promise((resolve, reject) => {
      let finished = false;
      const finish = (error: unknown, tile?: Tile) => {
        if (finished) return;
        finished = true; signal.removeEventListener('abort', abort);
        if (--current.subscribers === 0) {
          if (inflight.get(key) === current) inflight.delete(key);
          current.controller.abort();
        }
        if (error) reject(error); else resolve(tile!);
      };
      const abort = () => finish(cancelled());
      signal.addEventListener('abort', abort, {once: true});
      current.promise.then(tile => finish(null, tile), error => finish(error));
      if (signal.aborted) abort();
    });
  }

  app.get('/api/maps/tomtom/basic/:z/:x/:y.png', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const key = coordinates(req.params);
    if (!key) return res.status(400).json({code: 'INVALID_TILE_COORDINATES'});
    if (!apiKey) return res.status(503).json({code: 'TILE_RELAY_UNCONFIGURED'});
    const subscriber = new AbortController();
    const disconnect = () => subscriber.abort();
    res.once('close', disconnect);
    try {
      const tile = await getTile(key, subscriber.signal);
      if (res.destroyed) return;
      const seconds = Math.max(0, Math.floor((tile.expires - now()) / 1000));
      res.setHeader('Cache-Control', seconds ? `public, max-age=${seconds}` : 'no-store');
      res.type('image/png'); return res.send(tile.body);
    } catch (error) {
      if (subscriber.signal.aborted || res.destroyed) return;
      const failure = error instanceof TileError ? error : new TileError(502, 'TILE_UPSTREAM_ERROR');
      if (failure.retryAfter) res.setHeader('Retry-After', String(failure.retryAfter));
      return res.status(failure.status).json({code: failure.code});
    } finally { res.off('close', disconnect); }
  });
}
