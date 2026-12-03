import {boundedJsonGet, JsonGetError} from './boundedJsonGet';

export class TranslationError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
}

export async function translateText(input: unknown, fetchImpl: typeof fetch = fetch): Promise<string> {
    const {text, to} = (input ?? {}) as {text?: unknown; to?: unknown};
    if (text === undefined || text === '') return '';
    if (typeof text !== 'string' || text.length > 5000 || typeof to !== 'string' ||
        !/^[a-z]{2,3}(?:-[a-zA-Z0-9]{2,8}){0,2}$/.test(to)) {
        throw new TranslationError(400, 'Invalid translation request');
    }
    const url = new URL('https://translate.googleapis.com/translate_a/single');
    url.search = new URLSearchParams({client:'gtx', sl:'auto', tl:to, dt:'t', q:text}).toString();
    let value: unknown;
    try {
        ({value} = await boundedJsonGet(url, {timeoutMs: 5000, maxBytes: 256*1024,
            headers: {Accept: 'application/json'}, fetchImpl}));
    } catch (error) {
        if (error instanceof JsonGetError && error.message === 'request timeout') {
            throw new TranslationError(504, 'Translation timed out');
        }
        throw new TranslationError(502, 'Translation failed');
    }
    if (!Array.isArray(value) || !Array.isArray(value[0]) || !value[0].length ||
        !value[0].every(segment => Array.isArray(segment) && typeof segment[0] === 'string')) {
        throw new TranslationError(502, 'Translation failed');
    }
    return value[0].map(segment => segment[0]).join('');
}
