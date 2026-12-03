import assert from 'node:assert/strict';
import test from 'node:test';
import {readRemoteFlights,readRemoteFlight} from './remoteFlightFeed';

test('remote feed contract validates complete unique records and matching detail', async () => {
    const previousUrl = process.env.FLIGHT_FEED_URL;
    const previousFetch = globalThis.fetch;
    const record = {FlightId:1,FlightNo:'VN123',FlightDate:'2026-12-03',ArrDep:'D',Route:'LTH-HAN'};
    const query = {date:record.FlightDate,arrDep:'D' as const};
    let calls=0;
    let value:unknown = {data:[record],total:1};
    let status=200;
    try {
        process.env.FLIGHT_FEED_URL='http://127.0.0.1:12345/flights';
        globalThis.fetch=async target => {
            calls++;
            const parsed = new URL(String(target));
            if (parsed.pathname === '/flights') assert.equal(parsed.searchParams.get('date'),record.FlightDate);
            return status === 200 ? Response.json(value) : new Response(null,{status});
        };
        const result=await readRemoteFlights(query);
        assert.equal(result[0].FlightId,1);
        assert.equal(result[0].IsLive,false);
        value=[record,record];
        await assert.rejects(readRemoteFlights(query),/duplicate FlightId/);
        value={data:[record],total:2};
        await assert.rejects(readRemoteFlights(query),/pagination total/);
        value={data:{...record,FlightId:2}};
        await assert.rejects(readRemoteFlight(1),/detail FlightId mismatch/);
        value={data:record};
        assert.equal((await readRemoteFlight(1)).FlightId,1);
        status=404;
        const before=calls;
        assert.equal(await readRemoteFlight(1),null);
        assert.equal(calls,before+1);
    } finally {
        globalThis.fetch=previousFetch;
        if (previousUrl === undefined) delete process.env.FLIGHT_FEED_URL;
        else process.env.FLIGHT_FEED_URL=previousUrl;
    }
});
