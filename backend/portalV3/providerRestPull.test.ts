import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {pullRestFixture} from './providerRestPull';

const events=[{schemaVersion:1,eventId:'fixture-1',resourceId:'P1',kind:'parking',sequence:1,
    observedAt:'2026-11-25T00:00:00.000Z',data:{total:10,occupied:4,available:6}}];

test('fixture uses actual HTTP on a private numeric loopback socket',async t=>{
    const createServer=http.createServer;
    let requests=0;
    t.mock.method(http,'createServer',(options:http.ServerOptions,handler:http.RequestListener)=>{
        const server=createServer(options,(req,res)=>{
            requests++;
            assert.equal(req.socket.localAddress,'127.0.0.1');
            assert.equal(req.socket.remoteAddress,'127.0.0.1');
            assert.equal(req.method,'GET');
            assert.equal(req.url,'/wp31/snapshot');
            assert.equal(req.headers.accept,'application/json');
            for(const header of ['cookie','authorization','proxy-authorization','forwarded','x-forwarded-host'])
                assert.equal(req.headers[header],undefined);
            handler(req,res);
        });
        t.after(()=>assert.equal(server.listening,false));
        return server;
    });
    assert.deepEqual(await pullRestFixture('snapshot',events,1),{mode:'snapshot',events});
    assert.equal(requests,1);
});

for(const [name,reply] of [
    ['redirect',(res:http.ServerResponse)=>res.writeHead(302,{location:'/wp31/other'}).end()],
    ['overlong streamed body',(res:http.ServerResponse)=>{
        res.writeHead(200,{'Content-Type':'application/json'});
        res.write('x'.repeat(32768));
        res.end('x'.repeat(32769));
    }]
] as const) {
    test(`fixture rejects ${name} before accepting a snapshot`,async t=>{
        const createServer=http.createServer;
        let requests=0;
        t.mock.method(http,'createServer',(options:http.ServerOptions)=>createServer(options,(_req,res)=>{
            requests++;reply(res);
        }));
        await assert.rejects(pullRestFixture('snapshot',events,1),{code:'REST_PULL_INVALID_RESPONSE'});
        assert.equal(requests,1);
    });
}
