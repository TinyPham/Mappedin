import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import type sql from 'mssql';
import { registerRuntimeConfigRoutes } from './runtimeConfigRoutes';
import { hashJson } from '../releases/manifest';

const draft = '/api/admin/runtime-config/draft';
const empty = { schemaVersion: 1, site: {}, kiosk: {} };
const edited = { schemaVersion: 1, site: { theme: 'nightblue' }, kiosk: { locale: 'ja' } };
const proposal = { expectedRevision: 0, data: edited };

// A transactional SQL double. Every statement is scoped to this test's memory.
function createDatabase() {
    let committed = { head: 0, history: [] as Record<string, any>[] };
    let queue = Promise.resolve();
    const db = {
        schema: true,
        name: 'MappedIn3DModels_STG',
        failHeadWrite: false,
        statements: [] as string[],
        get state() { return committed; },
        transaction() {
            let state: typeof committed;
            let release: () => void;
            return {
                async begin() {
                    const previous = queue;
                    queue = new Promise<void>(resolve => { release = resolve; });
                    await previous;
                    state = structuredClone(committed);
                },
                async commit() { committed = state; release(); },
                async rollback() { release(); },
                request() {
                    const params: Record<string, any> = {};
                    return {
                        input(name: string, _type: unknown, value: unknown) { params[name] = value; return this; },
                        async query(statement: string) {
                            db.statements.push(statement);
                            const rows = (...recordset: unknown[]) => ({ recordset });
                            if (statement.includes('DB_NAME()')) return rows({ db: db.name, id: 2, sourceId: 1 });
                            if (statement.includes('sp_getapplock')) return rows({ lockStatus: 0 });
                            if (statement.includes('OBJECT_ID')) return rows({ head: db.schema ? 1 : null, history: db.schema ? 2 : null });
                            if (statement.includes('INSERT dbo.RuntimeConfigVersions')) {
                                const row = {
                                    Revision: params.revision, ExpectedRevision: params.expectedRevision,
                                    RestoreRevision: params.restoreRevision, Digest: params.digest,
                                    IdempotencyKey: params.idempotencyKey, RequestSha256: params.requestSha256,
                                    DataJson: params.dataJson, DataSha256: params.dataSha256,
                                    Actor: params.actor, CreatedAt: new Date('2026-11-19T00:00:00.000Z')
                                };
                                state.history.push(row);
                                return rows(row);
                            }
                            if (statement.includes('UPDATE dbo.RuntimeConfigDrafts')) {
                                if (db.failHeadWrite || state.head !== params.expectedRevision) return { rowsAffected: [0] };
                                state.head = params.revision;
                                return { rowsAffected: [1] };
                            }
                            if (statement.includes('FROM dbo.RuntimeConfigDrafts')) return rows({ Revision: state.head });
                            if (statement.includes('FROM dbo.RuntimeConfigVersions')) {
                                if ('idempotencyKey' in params) return rows(...state.history.filter(row => row.IdempotencyKey === params.idempotencyKey));
                                if ('revision' in params) return rows(...state.history.filter(row => row.Revision === params.revision));
                                return rows(...[...state.history].reverse());
                            }
                            throw new Error('Unexpected statement: ' + statement);
                        }
                    };
                }
            };
        }
    };
    return db;
}

async function serve(t: TestContext, enabled = true) {
    const db = createDatabase();
    const app = express();
    app.use(express.json());
    registerRuntimeConfigRoutes(app, {
        requireAdmin(req, res, next) {
            const mode = req.get('x-admin');
            if (!mode) return void res.sendStatus(401);
            Object.assign(req, {
                admin: { role: 'admin', sub: req.get('x-actor') || 'fixture' },
                adminAuthMode: mode === 'legacy' ? 'legacy' : 'database',
                adminAccount: mode === 'legacy' ? null : { mustChangePassword: mode === 'must-change' }
            });
            next();
        },
        enabled: () => enabled,
        getDbConnection: async () => db as unknown as sql.ConnectionPool
    });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    async function request(route: string, body?: unknown, headers: Record<string, string> = {}) {
        const response = await fetch(origin + draft + route, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { 'x-admin': 'database', 'content-type': 'application/json', origin, ...headers },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        return {
            status: response.status,
            cacheControl: response.headers.get('cache-control'),
            json: response.headers.get('content-type')?.includes('json') ? await response.json() : null
        };
    }
    const preview = (body: unknown = proposal, headers?: Record<string, string>) => request('/preview', body, headers);
    const apply = (body: unknown, headers?: Record<string, string>) => request('/apply', body, headers);
    return { db, request, preview, apply };
}

test('reads persisted drafts and previews only the typed delta against the saved revision', async t => {
    const portal = await serve(t);
    assert.deepEqual(await portal.request(''), {
        status: 200, cacheControl: 'no-store',
        json: { schemaVersion: 1, publicRuntimeAllowed: false, revision: 0,
            data: empty, dataSha256: hashJson(empty), history: [] }
    });
    const review = await portal.preview();
    assert.equal(review.status, 200);
    assert.equal(review.json.expectedRevision, 0);
    assert.equal(review.json.restoreRevision, null);
    assert.deepEqual(review.json.data, edited);
    assert.match(review.json.digest, /^[a-f0-9]{64}$/);
    assert.deepEqual(review.json.result.effective.kiosk, {
        theme: { value: 'nightblue', source: 'site' }, locale: { value: 'ja', source: 'kiosk' }
    });
    assert.deepEqual(review.json.result.diff.map(row => [row.scope, row.field]), [
        ['site', 'theme'], ['kiosk', 'theme'], ['kiosk', 'locale']
    ]);
    assert.equal(portal.db.state.head, 0);
    const applied = await portal.apply({ ...proposal, digest: review.json.digest, idempotencyKey: randomUUID() });
    assert.equal(applied.status, 200);
    assert.deepEqual(applied.json, {
        revision: 1, data: edited, replayed: false,
        entry: { revision: 1, expectedRevision: 0, digest: review.json.digest, actor: 'fixture',
            createdAt: '2026-11-19T00:00:00.000Z', restoreRevision: null }
    });
    const head = await portal.request('');
    assert.deepEqual(head.json.history, [applied.json.entry]);
    assert.deepEqual(head.json.data, edited);
    const next = await portal.preview({ expectedRevision: 1, data: { ...edited, kiosk: { locale: 'ko' } } });
    assert.deepEqual(next.json.result.diff, [{
        scope: 'kiosk', field: 'locale', from: { value: 'ja', source: 'kiosk' }, to: { value: 'ko', source: 'kiosk' }
    }]);
});

test('requires the reviewed digest and CAS, with actor-bound idempotent replay after later writes', async t => {
    const portal = await serve(t);
    const { json } = await portal.preview();
    assert.equal((await portal.apply({ ...proposal, digest: '0'.repeat(64), idempotencyKey: randomUUID() })).json.code,
        'RUNTIME_CONFIG_PREVIEW_REQUIRED');
    assert.equal((await portal.apply({ ...proposal, data: { ...edited, kiosk: { locale: 'ko' } },
        digest: json.digest, idempotencyKey: randomUUID() })).json.code, 'RUNTIME_CONFIG_PREVIEW_REQUIRED');
    const input = { ...proposal, digest: json.digest, idempotencyKey: randomUUID() };
    const competing = { ...input, idempotencyKey: randomUUID() };
    const results = await Promise.all([portal.apply(input), portal.apply(competing)]);
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    const index = results.findIndex(result => result.status === 200);
    const winner = [input, competing][index];
    assert.equal(results[1 - index].json.code, 'RUNTIME_CONFIG_CONFLICT');
    assert.equal((await portal.preview()).json.code, 'RUNTIME_CONFIG_CONFLICT');
    assert.equal((await portal.apply(winner, { 'x-actor': 'another-admin' })).json.code, 'RUNTIME_CONFIG_REQUEST_CONFLICT');
    const restore = { expectedRevision: 1, restoreRevision: 0 };
    const reviewedRestore = await portal.preview(restore);
    assert.deepEqual(reviewedRestore.json.data, empty);
    const restored = await portal.apply({ ...restore, digest: reviewedRestore.json.digest, idempotencyKey: randomUUID() });
    assert.equal(restored.json.revision, 2);
    assert.equal(restored.json.entry.restoreRevision, 0);
    assert.deepEqual(restored.json.data, empty);
    const replay = await portal.apply(winner);
    assert.deepEqual(replay.json, { ...results[index].json, replayed: true });
    const fromHistory = await portal.preview({ expectedRevision: 2, restoreRevision: 1 });
    assert.deepEqual(fromHistory.json.data, edited);
    const head = (await portal.request('')).json;
    assert.deepEqual(head.history.map(entry => entry.revision), [2, 1]);
    assert.deepEqual(head.data, empty);
});

test('fails closed on malformed proposals, missing migration, auth and wrong database', async t => {
    const portal = await serve(t);
    for (const body of [
        { ...proposal, unexpected: 'https://example.invalid' },
        { ...proposal, data: { ...edited, floor: {} } },
        { ...proposal, data: { ...edited, site: { code: 'example' } } },
        { ...proposal, data: { ...edited, kiosk: { locale: 'unsupported' } } },
        { ...proposal, restoreRevision: 0 },
        { ...proposal, expectedRevision: -1 },
        { expectedRevision: 0, restoreRevision: 6 },
        { expectedRevision: 0 }
    ]) assert.equal((await portal.preview(body)).status, 400);
    assert.equal((await portal.request('?ignored=1')).status, 400);
    for (const headers of [{ origin: '' }, { 'x-admin': 'legacy' }, { 'x-admin': 'must-change' }]) {
        assert.equal((await portal.preview(proposal, headers)).status, 403);
        assert.equal((await portal.apply({ ...proposal, digest: '0'.repeat(64), idempotencyKey: randomUUID() }, headers)).status, 403);
    }
    assert.equal((await portal.request('', undefined, { 'x-admin': '' })).status, 401);
    assert.deepEqual(portal.db.statements, []);
    portal.db.schema = false;
    assert.equal((await portal.request('')).json.code, 'WP13_SCHEMA_REQUIRED');
    portal.db.name = 'MappedIn3DModels';
    assert.equal((await portal.preview()).json.code, 'STAGING_ONLY');
    const disabled = await serve(t, false);
    assert.equal((await disabled.request('')).json.code, 'WP13_DISABLED');
    assert.deepEqual(disabled.db.statements, []);
});

test('rolls back history if the head CAS fails and lets the same reviewed request retry', async t => {
    const portal = await serve(t);
    const reviewed = await portal.preview();
    const input = { ...proposal, digest: reviewed.json.digest, idempotencyKey: randomUUID() };
    portal.db.failHeadWrite = true;
    assert.equal((await portal.apply(input)).json.code, 'RUNTIME_CONFIG_CONFLICT');
    assert.deepEqual(portal.db.state, { head: 0, history: [] });
    portal.db.failHeadWrite = false;
    assert.equal((await portal.apply(input)).json.replayed, false);
    assert.equal(portal.db.state.history.length, 1);
    portal.db.state.history[0].DataJson = JSON.stringify(empty);
    assert.equal((await portal.request('')).json.code, 'RUNTIME_CONFIG_INTEGRITY');
});

test('migration guards the independent staging database and scopes writes to two draft tables', () => {
    const migration = readFileSync(resolve(__dirname, '../../../database/patches/20261119_wp13_runtime_config_drafts.sql'), 'utf8');
    assert.match(migration, /DB_NAME\(\)\s*<>\s*N'MappedIn3DModels_STG'/);
    assert.match(migration, /DB_ID\(N'MappedIn3DModels'\)/);
    assert.deepEqual([...migration.matchAll(/CREATE TABLE dbo\.(\w+)/g)].map(match => match[1]),
        ['PortalRuntimeConfigDraftHead', 'PortalRuntimeConfigDraftHistory']);
    assert.match(migration, /BEGIN TRANSACTION[\s\S]*UNIQUE \(SiteId, IdempotencyKey\)[\s\S]*COMMIT TRANSACTION/);
});
