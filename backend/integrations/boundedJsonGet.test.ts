import assert from 'node:assert/strict';
import test from 'node:test';
import {boundedJsonGet} from './boundedJsonGet';
import {translateText} from './translation';

const url = new URL('https://example.invalid/data');
const options = {timeoutMs: 1000, maxBytes: 128};
const json = (value: unknown) => Response.json(value);

test('safe GET retries transient errors once, retaining headers and rejecting redirects', async () => {
    let calls = 0;
    const result = await boundedJsonGet(url, {...options, headers:{Authorization:'Bearer fixture'}, fetchImpl:async (target, init) => {
        calls++;
        assert.equal(String(target), String(url));
        assert.equal(init.method, 'GET');
        assert.equal(init.redirect, 'manual');
        assert.equal((init.headers as Record<string,string>).Authorization, 'Bearer fixture');
        return calls === 1 ? new Response(null, {status:503}) : json({ok:true});
    }});
    assert.deepEqual(result, {value:{ok:true},notFound:false});
    assert.equal(calls, 2);
    for (const status of [301, 400, 401, 403, 404]) {
        calls = 0;
        await assert.rejects(boundedJsonGet(url, {...options, fetchImpl:async () => {
            calls++;
            return new Response(null,{status,headers:{location:'https://other.invalid'}});
        }}), new RegExp('HTTP '+status));
        assert.equal(calls, 1);
    }
});

test('retry after must fit the shared budget; 404 detail is definitive', async () => {
    let calls = 0;
    await assert.rejects(boundedJsonGet(url, {...options,fetchImpl:async () => {
        calls++;
        return new Response(null,{status:429,headers:{'retry-after':'10'}});
    }}), /HTTP 429/);
    assert.equal(calls, 1);
    const absent = await boundedJsonGet(url,{...options,allowNotFound:true,fetchImpl:async () => new Response(null,{status:404})});
    assert.deepEqual(absent,{value:null,notFound:true});
});

test('rejects invalid encoding, malformed JSON and oversize body without retry', async () => {
    for (const body of [new Uint8Array([0xff]), new TextEncoder().encode('{'), new Uint8Array(129)]) {
        let calls=0;
        await assert.rejects(boundedJsonGet(url,{...options,fetchImpl:async () => {
            calls++;
            return new Response(body,{headers:{'content-type':'application/json'}});
        }}), /invalid JSON body|response byte limit exceeded/);
        assert.equal(calls,1);
    }
});

test('deadline includes stalled body and cancels it; network errors never expose credentials', async () => {
    let calls=0;
    let cancelled=0;
    await assert.rejects(boundedJsonGet(url,{timeoutMs:100,maxBytes:128,attempts:1,fetchImpl:async () => {
        calls++;
        return new Response(new ReadableStream({cancel(){cancelled++;}}),{headers:{'content-type':'application/json'}});
    }}), /request timeout/);
    assert.equal(calls,1);
    assert.equal(cancelled,1);
    await assert.rejects(boundedJsonGet(url,{...options,attempts:1,fetchImpl:async () => {
        throw Error('private-token-and-url');
    }}), error => error instanceof Error && error.message === 'request failed');
});

test('translation encodes parameters, combines segments and validates contract', async () => {
    const result = await translateText({text:'A&B + ?',to:'zh-CN'},async target => {
        const parsed = new URL(String(target));
        assert.equal(parsed.searchParams.get('q'),'A&B + ?');
        assert.equal(parsed.searchParams.get('tl'),'zh-CN');
        return json([[['A','a'],['B','b']]]);
    });
    assert.equal(result,'AB');
    assert.equal(await translateText({text:''},async () => {throw Error('unexpected fetch');}),'');
    await assert.rejects(translateText({text:'a',to:'en&q=x'},async () => {throw Error('unexpected fetch');}), /Invalid translation request/);
    await assert.rejects(translateText({text:'a',to:'en'},async () => json([[[]]])), /Translation failed/);
});
