import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import {registerEngagementRoutes} from './engagementRoutes';
import type {createEngagementService} from './engagementFixtures';

test('engagement routes are opt-in, admin-only, same-origin on writes and reject unexpected inputs', async () => {
    let enabled = false, calls = 0;
    const app = express();
    app.use(express.json());
    registerEngagementRoutes(app, {
        enabled: () => enabled,
        requireAdmin(req, res, next) {
            const mode = req.get('X-Test-Auth');
            if (!mode) { res.sendStatus(401); return; }
            Object.assign(req, {admin: {role: 'admin', sub: 'fixture-admin'}, adminAuthMode: mode,
                adminAccount: {id: 17, mustChangePassword: req.get('X-Test-Password') === 'old'}});
            next();
        },
        service: {
            async create(program, actorId) {
                calls++;
                return {program, actorId};
            }
        } as unknown as ReturnType<typeof createEngagementService>
    });
    const server = app.listen(0, '127.0.0.1');
    try {
        await new Promise<void>((resolve, reject) => {server.once('listening', resolve); server.once('error', reject);});
        const address = server.address();
        assert.ok(address && typeof address === 'object');
        const origin = `http://127.0.0.1:${address.port}`;
        const base = '/api/admin/v3/engagement-fixtures';
        const path = `${base}/fixture-lounge/lounge-access/subjects`;
        const headers = {'X-Test-Auth': 'database', Origin: origin, 'Content-Type': 'application/json'};
        assert.equal((await fetch(`${origin}${base}`)).status, 401);
        assert.equal((await fetch(`${origin}${base}`, {headers})).status, 503);
        enabled = true;
        const catalog = await fetch(`${origin}${base}`, {headers});
        assert.equal(catalog.status, 200);
        assert.equal(catalog.headers.get('Cache-Control'), 'no-store');
        assert.equal((await catalog.json()).programs.length, 2);
        assert.equal((await fetch(`${origin}/api/v1/sites/default/engagement-fixtures`, {headers})).status, 404);
        const post = (patch = {}, body = {}, pathSuffix = '') => fetch(`${origin}${path}${pathSuffix}`,
            {method: 'POST', headers: {...headers, ...patch}, body: JSON.stringify(body)});
        assert.equal((await post({'X-Test-Auth': 'legacy'})).status, 403);
        assert.equal((await post({'X-Test-Password': 'old'})).status, 403);
        assert.equal((await post({Origin: 'http://wrong.test'})).status, 403);
        assert.equal((await post({}, {email: 'private@example.com'})).status, 400);
        assert.equal((await post({}, {}, '?site=other')).status, 400);
        assert.equal(calls, 0);
        const created = await post();
        assert.equal(created.status, 201);
        assert.deepEqual(await created.json(), {program: {partnerId: 'fixture-lounge', programId: 'lounge-access'}, actorId: 17});
        assert.equal(calls, 1);
    } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});
