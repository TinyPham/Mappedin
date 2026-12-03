import {setTimeout as sleep} from 'node:timers/promises';
import {performance} from 'node:perf_hooks';

export class JsonGetError extends Error {
    constructor(message: string, readonly retryable = false, readonly retryAfterMs = 0) { super(message); }
}

type Options = {
    timeoutMs: number;
    maxBytes: number;
    headers?: Record<string, string>;
    allowNotFound?: boolean;
    validateHeaders?: (headers: Headers) => void;
    fetchImpl?: typeof fetch;
    attempts?: 1 | 2;
};

function retryAfter(headers: Headers): number {
    const value = headers.get('retry-after');
    if (!value) return 0;
    if (/^\d+$/.test(value)) return Number(value) * 1000;
    const date = Date.parse(value);
    return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

async function attempt(url: URL, options: Options, timeoutMs: number) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let response: Response | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            reject(new JsonGetError('request timeout', true));
            controller.abort();
        }, timeoutMs);
    });
    try {
        try {
            response = await Promise.race([(options.fetchImpl ?? fetch)(url, {
                method: 'GET', headers: options.headers, redirect: 'manual', signal: controller.signal
            }), deadline]);
        } catch (error) {
            if (error instanceof JsonGetError) throw error;
            throw new JsonGetError('request failed', true);
        }
        if (options.allowNotFound && response.status === 404) return {value: null, notFound: true};
        if (response.status !== 200) {
            const transient = response.status === 408 || response.status === 429 || [500, 502, 503, 504].includes(response.status);
            throw new JsonGetError(`HTTP ${response.status}`, transient, retryAfter(response.headers));
        }
        options.validateHeaders?.(response.headers);
        const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        if (contentType !== 'application/json' && !/^application\/[a-z0-9.+-]+\+json$/.test(contentType)) {
            throw new JsonGetError('expected JSON content type');
        }
        const length = response.headers.get('content-length');
        if (length !== null && (!/^\d+$/.test(length) || Number(length) > options.maxBytes)) {
            throw new JsonGetError('response byte limit exceeded');
        }
        if (!response.body) throw new JsonGetError('missing JSON body');
        reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8', {fatal: true});
        let bytes = 0;
        let body = '';
        while (true) {
            let chunk: ReadableStreamReadResult<Uint8Array>;
            try { chunk = await Promise.race([reader.read(), deadline]); }
            catch (error) {
                if (error instanceof JsonGetError) throw error;
                throw new JsonGetError('response read failed', true);
            }
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > options.maxBytes) throw new JsonGetError('response byte limit exceeded');
            try { body += decoder.decode(chunk.value, {stream: true}); }
            catch { throw new JsonGetError('invalid JSON body'); }
        }
        try { return {value: JSON.parse(body + decoder.decode()) as unknown, notFound: false}; }
        catch { throw new JsonGetError('invalid JSON body'); }
    } finally {
        clearTimeout(timer);
        controller.abort();
        if (reader) void reader.cancel().catch(() => {});
        else if (response?.body) void response.body.cancel().catch(() => {});
    }
}

/** Retry only safe reads, with one shared deadline covering headers, body and backoff. */
export async function boundedJsonGet(url: URL, options: Options) {
    const end = performance.now() + options.timeoutMs;
    const attempts = options.attempts ?? 2;
    for (let number = 1; ; number++) {
        const remaining = Math.floor(end - performance.now());
        if (remaining <= 0) throw new JsonGetError('request timeout');
        const timeout = number < attempts ? Math.max(1, Math.floor(remaining / 2)) : remaining;
        try { return await attempt(url, options, timeout); }
        catch (error) {
            if (!(error instanceof JsonGetError) || !error.retryable || number >= attempts) throw error;
            const delay = Math.max(100, error.retryAfterMs);
            if (delay >= end - performance.now()) throw error;
            await sleep(delay);
        }
    }
}
