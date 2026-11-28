import assert from 'node:assert/strict';
import test from 'node:test';
import type { Application, RequestHandler } from 'express';
import sql from 'mssql';
import { registerModelTemplatesRoutes } from './modelTemplatesRoutes';
import { hashJson } from '../releases/manifest';

const route = '/api/admin/model-templates';
const templateId = '11111111-1111-4111-8111-111111111111';
const assetId = '22222222-2222-4222-8222-222222222222';
const sha256 = 'a'.repeat(64);
const thumbnail = { assetId, revision: 1, sha256 };
const firstKey = '33333333-3333-4333-8333-333333333333';
const secondKey = '44444444-4444-4444-8444-444444444444';
const thirdKey = '55555555-5555-4555-8555-555555555555';
const proposal = {
    templateId, expectedVersion: 0,
    change: {
        kind: 'upsert', name: 'Cart', group: 'Ground equipment', subCategoryIds: [34, 12],
        unit: 'm', upAxis: 'Y', defaultScale: [1, 1, 1], legacyAvailableModelsId: 42,
        thumbnail, note: 'Initial template',
    },
};

type Params = Record<string, any>;

function createHarness({ database = 'MappedIn3DModels_STG', enabled = true } = {}) {
    const rows: Params[] = [];
    const memberships: Params[] = [];
    const statements: string[] = [];
    const subCategories = [{ id: 12, categoryId: 3, name: 'Vehicles' }, { id: 34, categoryId: 4, name: 'Equipment' }];
    const legacyModels = [{ id: 42, name: 'Baggage cart', active: true }];
    const thumbnails = [{ ...thumbnail, label: 'Cart thumbnail' }];
    const modelAssets = [{ assetId: '66666666-6666-4666-8666-666666666666', revision: 1,
        sha256: 'b'.repeat(64), label: 'Cart GLB', format: 'glb', originalFilename: 'cart.glb' }];
    const routes = new Map<string, RequestHandler[]>();
    let membershipFailure = false;
    let connections = 0;
    const requireAdmin: RequestHandler = (_req, _res, next) => next();
    const app = {
        get(path: string, ...handlers: RequestHandler[]) { routes.set('GET ' + path, handlers); },
        post(path: string, ...handlers: RequestHandler[]) { routes.set('POST ' + path, handlers); },
    } as unknown as Application;

    function transaction() {
        const prior = [rows.length, memberships.length];
        return {
            async begin(level: number) { assert.equal(level, sql.ISOLATION_LEVEL.SERIALIZABLE); },
            async commit() {},
            async rollback() { rows.length = prior[0]; memberships.length = prior[1]; },
            request() {
                const args: Params = {};
                const req = {
                    input(name: string, _type: unknown, value: unknown) { args[name] = value; return req; },
                    async query(statement: string) {
                        statements.push(statement);
                        const versions = rows.filter(row => row.templateId === args.templateId);
                        const latest = (id: string) => Math.max(0, ...rows.filter(row => row.templateId === id).map(row => row.version));
                        const withMemberships = (row: Params) => ({
                            ...row, subCategoriesJson: JSON.stringify(memberships.filter(child =>
                                child.templateId === row.templateId && child.version === row.version).map(({ id }) => ({ id }))),
                        });
                        if (statement.includes('DB_NAME()')) return { recordset: [{ db: database, id: 2, sourceId: 1 }] };
                        if (statement.includes('sp_getapplock')) return { recordset: [{ lockStatus: 0 }] };
                        if (statement.includes('OBJECT_ID')) return { recordset: [{ versions: 1, memberships: 2,
                            assetHeads: 3, assetRevisions: 4, assetReviews: 5,
                            modelHeads: 6, modelRevisions: 7, modelReviews: 8 }] };
                        if (statement.includes('INSERT dbo.ModelTemplateVersions')) {
                            if (latest(args.templateId) !== args.expectedVersion) return { rowsAffected: [0] };
                            rows.push({ ...args });
                            return { rowsAffected: [1] };
                        }
                        if (statement.includes('INSERT dbo.ModelTemplateCategories')) {
                            if (membershipFailure) throw new Error('private membership failure');
                            const ids: number[] = JSON.parse(args.subCategoryIds);
                            memberships.push(...ids.map(id => ({ id, templateId: args.templateId, version: args.version })));
                            return { rowsAffected: [ids.length] };
                        }
                        if (statement.includes('FROM dbo.ModelTemplateVersions')) {
                            const found = args.requestId ? rows.filter(row => row.requestId === args.requestId)
                                : args.version !== undefined ? versions.filter(row => row.version === args.version)
                                : args.templateId ? (statement.includes('TOP (1)') ? versions.slice(-1) : versions.slice().reverse())
                                : rows.filter(row => row.version === latest(row.templateId));
                            return { recordset: found.map(withMemberships) };
                        }
                        if (statement.includes('FROM dbo.SubCategories')) return { recordset: subCategories.filter(row =>
                            args.subCategoryIds === undefined || JSON.parse(args.subCategoryIds).includes(row.id)).map(row => ({ ...row })) };
                        if (statement.includes('FROM dbo.AvailableModels')) return { recordset: legacyModels.filter(row => args.legacyId === undefined || row.id === args.legacyId).map(row => ({ ...row })) };
                        if (statement.includes('FROM dbo.ImageAssets')) {
                            assert.match(statement, /h\.Kind\s*=\s*'thumbnail'/i);
                            assert.match(statement, /v\.Decision\s*=\s*'approve'/i);
                            assert.doesNotMatch(statement, /\bBytes\b/i);
                            return { recordset: thumbnails.filter(row => args.assetId === undefined ||
                                row.assetId === args.assetId && row.revision === args.revision).map(row => ({ ...row })) };
                        }
                        if (statement.includes('FROM dbo.ModelAssetVersions')) {
                            assert.match(statement, /v\.Decision\s*=\s*'approve'/i);
                            assert.match(statement, /\$\.status.*checked/i);
                            assert.doesNotMatch(statement, /\bBytes\b/i);
                            return { recordset: modelAssets.filter(row => args.assetId === undefined ||
                                row.assetId === args.assetId && row.revision === args.revision).map(row => ({ ...row })) };
                        }
                        throw new Error('Unexpected SQL: ' + statement);
                    },
                };
                return req;
            },
        };
    }

    registerModelTemplatesRoutes(app, {
        requireAdmin, enabled: () => enabled, sql,
        async getDbConnection() {
            connections++;
            return { transaction } as unknown as sql.ConnectionPool;
        },
    });
    assert.deepEqual([...routes.keys()].sort(), ['GET ' + route, 'GET ' + route + '/:templateId', 'POST ' + route + '/apply', 'POST ' + route + '/preview']);
    return {
        rows, memberships, statements, legacyModels, thumbnails, modelAssets,
        get connections() { return connections; },
        failMemberships() { membershipFailure = true; },
        async request(method: 'GET' | 'POST', path = '', body?: unknown, overrides: Params = {}) {
            const handlers = routes.get(method + ' ' + route + path);
            assert.ok(handlers?.includes(requireAdmin));
            const output = { status: 200, headers: {} as Record<string, string>, body: null as any };
            const req = {
                method, query: {}, body, params: { templateId }, protocol: 'https',
                admin: { role: 'admin', sub: 'real-admin' }, adminAuthMode: 'database', adminAccount: { mustChangePassword: false },
                get(name: string) { return { origin: 'https://staging.example', host: 'staging.example' }[name]; },
                ...overrides,
            };
            const res = {
                setHeader(name: string, value: string) { output.headers[name] = value; },
                status(status: number) { output.status = status; return res; },
                json(result: unknown) { output.body = result; },
                locals: {},
            };
            const run = (index: number) => handlers[index]?.(req as never, res as never, (() => run(index + 1)) as never);
            await run(0);
            return output;
        },
    };
}

test('lists staging metadata and creates a version only after reviewing its canonical preview', async () => {
    const api = createHarness();
    const registry = await api.request('GET');
    assert.equal(registry.headers['Cache-Control'], 'no-store');
    assert.deepEqual(registry.body.templates, []);
    assert.deepEqual(registry.body.options.legacyModels, [{ id: 42, name: 'Baggage cart', active: true, binaryStatus: 'unverified' }]);
    assert.deepEqual(registry.body.options.thumbnails, [{ ...thumbnail, label: 'Cart thumbnail' }]);
    const preview = await api.request('POST', '/preview', proposal);
    assert.equal(preview.status, 200);
    assert.equal(preview.body.before, null);
    assert.equal(preview.body.publishAllowed, false);
    assert.equal(preview.body.publicRuntimeAllowed, false);
    assert.equal(preview.body.references.legacyModel.binaryStatus, 'unverified');
    assert.deepEqual(preview.body.candidate.subCategoryIds, [12, 34]);
    assert.equal(api.rows.length, 0);
    const wrong = await api.request('POST', '/apply', { ...proposal, change: { ...proposal.change, name: 'Different' },
        idempotencyKey: firstKey, previewSha256: preview.body.previewSha256 });
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.code, 'WP12_TEMPLATE_PREVIEW_MISMATCH');
    const result = await api.request('POST', '/apply', { ...proposal, idempotencyKey: firstKey, previewSha256: preview.body.previewSha256 });
    assert.equal(result.status, 200);
    assert.equal(result.body.replayed, false);
    assert.deepEqual(result.body.version, {
        ...preview.body.candidate, createdBy: 'real-admin', createdAt: result.body.version.createdAt,
        previewSha256: preview.body.previewSha256, versionSha256: hashJson(preview.body.candidate),
    });
    assert.ok(Number.isFinite(Date.parse(result.body.version.createdAt)));
    assert.deepEqual(api.memberships.map(({ id }) => id), [12, 34]);
    assert.deepEqual((await api.request('GET')).body.templates, [result.body.version]);
    assert.deepEqual((await api.request('GET', '/:templateId')).body.versions, [result.body.version]);
    assert.ok(api.statements.some(statement => statement.includes("@LockMode=N'Exclusive'")));
    assert.ok(api.statements.every(statement => !/\b(?:UPDATE|DELETE|INSERT\s+(?:INTO\s+)?dbo\.(?!ModelTemplate))/i.test(statement)));
});

test('enforces per-template CAS, replays the original version, and restores by appending', async () => {
    const api = createHarness();
    async function reviewed(input: unknown, idempotencyKey: string) {
        const preview = await api.request('POST', '/preview', input);
        assert.equal(preview.status, 200);
        return { ...input as object, idempotencyKey, previewSha256: preview.body.previewSha256 };
    }
    const first = await reviewed(proposal, firstKey);
    const initial = (await api.request('POST', '/apply', first)).body.version;
    const update = { ...proposal, expectedVersion: 1, change: { ...proposal.change, name: 'New name',
        legacyAvailableModelsId: null, thumbnail: null, subCategoryIds: [] } };
    const second = await reviewed(update, secondKey);
    const stale = await reviewed({ ...update, change: { ...update.change, name: 'Stale' } }, thirdKey);
    assert.equal((await api.request('POST', '/apply', second)).body.version.version, 2);
    assert.equal((await api.request('POST', '/apply', stale)).body.code, 'WP12_TEMPLATE_VERSION_CONFLICT');
    const retry = (await api.request('POST', '/apply', first)).body;
    assert.equal(retry.replayed, true);
    assert.deepEqual(retry.version, initial);
    assert.equal((await api.request('POST', '/apply', first, { admin: { role: 'admin', sub: 'different-admin' } })).body.code,
        'WP12_TEMPLATE_REQUEST_CONFLICT');
    const restore = await reviewed({ templateId, expectedVersion: 2, change: { kind: 'restore', version: 1, note: 'Restore cart' } }, thirdKey);
    const restored = (await api.request('POST', '/apply', restore)).body.version;
    assert.equal(restored.restoredFromVersion, 1);
    assert.equal(restored.name, initial.name);
    assert.deepEqual(restored.thumbnail, thumbnail);
    assert.equal(restored.note, 'Restore cart');
    assert.deepEqual((await api.request('GET', '/:templateId')).body.versions.map(row => row.version), [3, 2, 1]);
});

test('rechecks metadata and exact approved thumbnail references at apply', async () => {
    const api = createHarness();
    const preview = await api.request('POST', '/preview', proposal);
    api.legacyModels[0].name = 'Changed name';
    const apply = { ...proposal, idempotencyKey: firstKey, previewSha256: preview.body.previewSha256 };
    assert.equal((await api.request('POST', '/apply', apply)).body.code, 'WP12_TEMPLATE_PREVIEW_MISMATCH');
    api.thumbnails[0].sha256 = 'b'.repeat(64);
    assert.equal((await api.request('POST', '/apply', apply)).body.code, 'WP12_TEMPLATE_REFERENCE_INVALID');
    assert.equal((await api.request('POST', '/preview', { ...proposal, change: { ...proposal.change, thumbnail: null, subCategoryIds: [999] } })).body.code,
        'WP12_TEMPLATE_REFERENCE_INVALID');
    assert.equal(api.rows.length, 0);
});

test('binds an exact approved GLB revision and rejects a changed model digest', async () => {
    const api = createHarness();
    const modelAsset = api.modelAssets[0];
    const reference = { assetId: modelAsset.assetId, revision: modelAsset.revision, sha256: modelAsset.sha256 };
    const input = { ...proposal, change: { ...proposal.change, modelAsset: reference } };
    const preview = await api.request('POST', '/preview', input);
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body.references.modelAsset, modelAsset);
    const apply = { ...input, previewSha256: preview.body.previewSha256, idempotencyKey: firstKey };
    const result = await api.request('POST', '/apply', apply);
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.version.modelAsset, reference);
    api.modelAssets[0].sha256 = 'c'.repeat(64);
    const next = await api.request('POST', '/preview', { ...input, expectedVersion: 1 });
    assert.equal(next.status, 409);
    assert.equal(next.body.code, 'WP12_TEMPLATE_REFERENCE_INVALID');
});

test('enforces staging, author permissions, and a closed input shape before repository work', async () => {
    const disabled = createHarness({ enabled: false });
    assert.equal((await disabled.request('GET')).status, 503);
    assert.equal(disabled.connections, 0);
    const source = createHarness({ database: 'MappedIn3DModels' });
    assert.equal((await source.request('GET')).body.code, 'STAGING_ONLY');
    assert.equal(source.statements.length, 1);
    const api = createHarness();
    assert.equal((await api.request('POST', '/preview', proposal, { adminAuthMode: 'environment' })).status, 403);
    assert.equal((await api.request('POST', '/preview', proposal, { adminAccount: { mustChangePassword: true } })).status, 403);
    assert.equal((await api.request('POST', '/preview', proposal, { get: () => 'https://foreign.example' })).status, 403);
    for (const invalid of [
        { ...proposal, publicRuntimeAllowed: true },
        { ...proposal, change: { ...proposal.change, modelUrl: '/model.glb' } },
        { ...proposal, change: { ...proposal.change, subCategoryIds: [12, 12] } },
        { ...proposal, change: { ...proposal.change, defaultScale: [1, 0, 1] } },
        { ...proposal, change: { ...proposal.change, upAxis: 'x' } },
    ]) assert.equal((await api.request('POST', '/preview', invalid)).status, 400);
    assert.equal(api.connections, 0);
});

test('rolls back a partially persisted version and keeps SQL errors private', async () => {
    const api = createHarness();
    const preview = await api.request('POST', '/preview', proposal);
    api.failMemberships();
    const result = await api.request('POST', '/apply', { ...proposal, idempotencyKey: firstKey, previewSha256: preview.body.previewSha256 });
    assert.equal(result.status, 500);
    assert.doesNotMatch(JSON.stringify(result.body), /private membership failure/);
    assert.equal(api.rows.length, 0);
    assert.equal(api.memberships.length, 0);
});
