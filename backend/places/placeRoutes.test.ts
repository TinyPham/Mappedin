import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type {AddressInfo} from 'node:net';
import {registerPlaceInventoryRoutes} from './placeRoutes';

test('Place inventory HTTP boundary protects reads, rejects non-STG and exposes no mutation route', async () => {
    const app = express();
    let connections = 0;
    registerPlaceInventoryRoutes(app, {
        requireAdmin(req,res,next) {
            if (req.get('x-fixture-admin') !== 'yes') {res.status(401).json({error:'Unauthorized'});return;}
            next();
        },
        getDbConnection: async () => {
            connections++;
            return {request: () => ({query: async () => ({recordset:[{
                databaseName:'MappedIn3DModels',databaseId:5,sourceId:5
            }]})})} as any;
        },
        sql: {} as any
    });
    const server=app.listen(0,'127.0.0.1');
    try {
        await new Promise<void>(resolve => server.once('listening',resolve));
        const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/places`;
        const denied=await fetch(base+'?sourceKey=legacy-import:v1');
        assert.equal(denied.status,401);
        assert.equal(connections,0);
        const blocked=await fetch(base+'?sourceKey=legacy-import:v1',{headers:{'x-fixture-admin':'yes'}});
        assert.equal(blocked.status,503);
        assert.equal((await blocked.json()).code,'STAGING_ONLY');
        assert.equal(blocked.headers.get('cache-control'),'no-store');
        const malformed=await fetch(base+'?sourceKey=legacy-import:v1&pageSize=1000',{headers:{'x-fixture-admin':'yes'}});
        assert.equal(malformed.status,400);
        const mutation=await fetch(base,{method:'POST',headers:{'x-fixture-admin':'yes'}});
        assert.equal(mutation.status,404);
    } finally {
        await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    }
});
