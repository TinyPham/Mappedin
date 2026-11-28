import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type sql from 'mssql';
import { registerRuntimeConfigRoutes } from './runtimeConfigRoutes';

const path = '/api/admin/runtime-config';
const request = { schemaVersion: 1, site: { theme: 'nightblue' }, kiosk: { locale: 'ja' } };
const staging = { db: 'MappedIn3DModels_STG', id: 2, sourceId: 1 };

async function serve(t: TestContext, options: {
    enabled?: boolean;
    database?: typeof staging | null;
    failure?: Error;
} = {}) {
    const { enabled = true, database = staging, failure } = options;
    const app = express();
    app.use(express.json());
    const statements: string[] = [];
    let connections = 0;
    registerRuntimeConfigRoutes(app, {
        requireAdmin(req, res, next) {
            const mode = req.get('x-fixture-admin');
            if (!mode) return void res.status(401).json({ error: 'Admin authentication required' });
            Object.assign(req, {
                admin: { sub: 'fixture', role: 'admin' },
                adminAuthMode: mode === 'legacy' ? 'legacy' : 'database',
                adminAccount: mode === 'database' || mode === 'must-change'
                    ? { id: 1, isActive: true, role: 'admin', mustChangePassword: mode === 'must-change' } : null
            });
            next();
        },
        enabled: () => enabled,
        async getDbConnection() {
            connections++;
            if (!database) return null;
            return { request: () => ({ async query(statement: string) {
                statements.push(statement);
                if (failure) throw failure;
                return { recordset: [database] };
            } }) } as unknown as sql.ConnectionPool;
        }
    });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    await new Promise<void>(resolve => server.once('listening', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return {
        origin, statements,
        get connections() { return connections; },
        get: (route = path, admin = 'database') => fetch(origin + route, {
            headers: admin ? { 'x-fixture-admin': admin } : {}
        }),
        post: (headers: Record<string, string> = {}, route = path + '/preview', body: unknown = request) =>
            fetch(origin + route, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-fixture-admin': 'database', origin, ...headers },
                body: JSON.stringify(body)
            })
    };
}

test('only admin endpoints expose read and preview, and both require authentication', async t => {
    const portal = await serve(t);
    assert.equal((await portal.get(path, '')).status, 401);
    assert.equal((await portal.post({ 'x-fixture-admin': '' })).status, 401);
    assert.equal((await portal.get('/api/runtime-config')).status, 404);
    assert.equal((await portal.post({}, '/api/runtime-config/preview')).status, 404);
    assert.equal((await portal.post({}, path + '/apply')).status, 404);
    assert.equal(portal.connections, 0);
});

test('returns no-store defaults and preview only after checking the staging binding', async t => {
    const portal = await serve(t);
    const read = await portal.get(path, 'legacy');
    assert.equal(read.status, 200);
    assert.equal(read.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await read.json(), {
        schemaVersion: 1, defaults: { theme: 'classic', locale: 'vn' },
        capabilities: {
            themes: ['classic', 'honeycrisp', 'nightblue', 'beachplease', 'freshmint', 'starlight'],
            locales: ['vn', 'en', 'zh', 'ja', 'ko']
        },
        publicRuntimeAllowed: false
    });
    const preview = await portal.post();
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('cache-control'), 'no-store');
    const output = await preview.json();
    assert.equal(output.publicRuntimeAllowed, false);
    assert.match(output.digest, /^[0-9a-f]{64}$/);
    assert.deepEqual(output.result.effective.kiosk, {
        theme: { value: 'nightblue', source: 'site' }, locale: { value: 'ja', source: 'kiosk' }
    });
    assert.equal(output.result.diff.length, 2);
    assert.deepEqual(portal.statements, Array(2).fill(
        "SELECT DB_NAME() AS db,DB_ID() AS id,DB_ID(N'MappedIn3DModels') AS sourceId"
    ));
});

test('requires a same-origin Origin and a verified database admin for preview', async t => {
    const portal = await serve(t);
    for (const headers of [
        { origin: '' }, { origin: 'null' }, { origin: 'https://example.invalid' },
        { origin: portal.origin + '/' }, { 'sec-fetch-site': 'cross-site' }
    ]) {
        const response = await portal.post(headers);
        assert.equal(response.status, 403);
        assert.equal((await response.json()).code, 'SAME_ORIGIN_REQUIRED');
    }
    for (const admin of ['legacy', 'no-account']) {
        const response = await portal.post({ 'x-fixture-admin': admin });
        assert.equal(response.status, 403);
        assert.equal((await response.json()).code, 'WP13_DATABASE_ADMIN_REQUIRED');
    }
    const password = await portal.post({ 'x-fixture-admin': 'must-change' });
    assert.equal(password.status, 403);
    assert.equal((await password.json()).code, 'PASSWORD_CHANGE_REQUIRED');
    assert.equal(portal.connections, 0);
});

test('rejects query parameters on both routes and an invalid body before touching SQL', async t => {
    const portal = await serve(t);
    assert.equal((await portal.get(path + '?scope=public')).status, 400);
    assert.equal((await portal.get(path + '?__proto__=ignored')).status, 400);
    assert.equal((await portal.post({}, path + '/preview?kiosk=other')).status, 400);
    const response = await portal.post({}, path + '/preview', { ...request, kiosk: { locale: 'xx' } });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'UNSUPPORTED_CAPABILITY');
    assert.equal(portal.connections, 0);
});

test('fails closed when disabled, disconnected or bound to the source database', async t => {
    const disabled = await serve(t, { enabled: false });
    const disconnected = await serve(t, { database: null });
    const wrongDatabase = await serve(t, { database: { ...staging, db: 'MappedIn3DModels' } });
    const sameIdentity = await serve(t, { database: { ...staging, id: staging.sourceId } });
    for (const [portal, code, guardReads] of [
        [disabled, 'WP13_DISABLED', 0], [disconnected, 'DATABASE_UNAVAILABLE', 0],
        [wrongDatabase, 'STAGING_ONLY', 2], [sameIdentity, 'STAGING_ONLY', 2]
    ] as const) {
        for (const response of [await portal.get(), await portal.post()]) {
            assert.equal(response.status, 503);
            assert.deepEqual(Object.keys(await response.clone().json()).sort(), ['code', 'error']);
            assert.equal((await response.json()).code, code);
        }
        assert.equal(portal.statements.length, guardReads);
    }
    assert.equal(disabled.connections, 0);
});

test('does not expose connection details when the staging guard fails', async t => {
    const portal = await serve(t, { failure: new Error('private database detail') });
    const response = await portal.post();
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { code: 'WP13_FAILED', error: 'Unable to process the staging runtime configuration request.' });
});

test('hierarchy preview validates scoped identities and requires a staging database admin', async t => {
    const portal = await serve(t);
    const scoped = {
        schemaVersion: 1, base: request,
        context: { buildingId: 'T1', floorId: 'GF', kioskId: 'K1' },
        overrides: {
            buildings: { T1: { locale: 'ko' } }, floors: { GF: { theme: 'freshmint' } },
            categories: {}, places: {}, kiosks: { K1: { theme: 'starlight' } }
        }
    };
    const endpoint = path + '/hierarchy/preview';
    assert.equal((await portal.post({ 'x-fixture-admin': '' }, endpoint, scoped)).status, 401);
    assert.equal((await portal.post({ 'x-fixture-admin': 'legacy' }, endpoint, scoped)).status, 403);
    assert.equal(portal.connections, 0);
    const invalid = await portal.post({}, endpoint, { ...scoped, context: { floorId: '../escape' } });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, 'INVALID_INPUT');
    assert.equal(portal.connections, 0);
    const preview = await portal.post({}, endpoint, scoped);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('cache-control'), 'no-store');
    const payload = await preview.json();
    assert.equal(payload.publicRuntimeAllowed, false);
    assert.deepEqual(payload.result.effective, {
        theme: { value: 'starlight', source: 'kiosk:K1' },
        locale: { value: 'ja', source: 'kiosk' }
    });
    assert.equal(portal.statements.length, 1);
});
