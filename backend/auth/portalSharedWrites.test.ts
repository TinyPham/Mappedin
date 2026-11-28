import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import express, { type RequestHandler } from 'express';
import sql from 'mssql';
import { registerAssetLibraryRoutes } from '../assets/assetLibraryRoutes';
import { createKioskRepository } from '../kiosks/kioskRepository';
import { registerKioskRoutes } from '../kiosks/kioskRoutes';
import { registerModelAssetRoutes } from '../modelCatalog/modelAssetRoutes';
import { registerModelTemplatesRoutes } from '../modelCatalog/modelTemplatesRoutes';
import { createPortalV3Repository } from '../portalV3/repository';
import { registerPortalV3Routes } from '../portalV3/routes';
import { registerServiceTemplateRoutes } from '../portalV3/serviceTemplateRoutes';
import type { ServiceTemplateRepository } from '../portalV3/serviceTemplateRepository';
import { canAccessPortal } from './portalPermissions';

const id = '11111111-1111-4111-8111-111111111111';
const digest = 'a'.repeat(64);
const place = { names: { vi: 'New name' } };
const provider = { key: 'fixture', name: 'Fixture', transport: 'fixture', secretRef: null, active: true };
const service = { kind: 'shuttle', names: { vi: 'Shuttle' }, placeIds: [], resources: [], actions: [], channels: ['web'], active: false };
const partner = { name: 'Example partner', brand: 'Example', placeIds: [], active: true };
const campaign = { name: 'Example campaign', kind: 'featured', startsAt: '2026-11-28T00:00:00Z',
    endsAt: '2026-11-29T00:00:00Z', placeIds: [id], channels: ['web'], priority: 1, sponsored: false, enabled: true };
const template = { templateId: id, change: { kind: 'upsert', name: 'Cart', group: 'Equipment', subCategoryIds: [],
    unit: 'm', upAxis: 'Y', defaultScale: [1, 1, 1], legacyAvailableModelsId: null, thumbnail: null, note: 'Review' } };

async function serve(t: TestContext) {
    const app = express();
    const parse = express.json();
    app.use((req, res, next) => req.path.endsWith('/upload') ? next() : parse(req, res, next));
    const requireAdmin: RequestHandler = (req, res, next) => {
        const permissions = req.get('x-test-permissions')?.split(',') ?? [];
        if (!canAccessPortal(req.method, req.originalUrl, permissions)) {
            return void res.status(403).json({ error: 'Permission denied' });
        }
        Object.assign(req, { admin: { role: 'admin', sub: 'operator' }, adminAuthMode: 'database',
            adminAccount: { role: 'operator', permissions, mustChangePassword: false } });
        next();
    };
    const state = { kioskExists: false, kioskWrites: 0, kioskCommits: 0, kioskRollbacks: 0,
        providerRevision: 0, entityWrites: 0, importTransactions: 0 };
    function kioskTransaction() {
        let locked = false;
        let active = false;
        return {
            async begin(level: number) { assert.equal(level, sql.ISOLATION_LEVEL.SERIALIZABLE); active = true; },
            async commit() { assert.ok(active && locked); active = false; state.kioskCommits++; },
            async rollback() { assert.ok(active && locked); active = false; state.kioskRollbacks++; },
            request() {
                const request = {
                    input(name: string, _type: unknown, value: unknown) {
                        if (name.toLowerCase() === 'kioskid') assert.equal(value, 'K1');
                        return request;
                    },
                    async query(statement: string) {
                        assert.ok(active);
                        assert.match(statement, /dbo\.KioskDevices\s+WITH\s*\(UPDLOCK,\s*HOLDLOCK\)/i);
                        locked = true;
                        return { recordset: state.kioskExists ? [{ KioskId: 'K1' }] : [] };
                    },
                    async execute(procedure: string) {
                        assert.ok(active && locked);
                        assert.equal(procedure, 'dbo.SP_UpsertKioskDevice');
                        state.kioskExists = true;
                        state.kioskWrites++;
                        return { recordset: [{ KioskId: 'K1' }] };
                    },
                };
                return request;
            },
        };
    }
    const kiosk = createKioskRepository({
        sql, getDbConnection: async () => ({ transaction: kioskTransaction,
            request() { throw new Error('Operator writes must run in the transaction'); } }),
    });
    registerKioskRoutes(app, { requireAdmin, repository: kiosk });

    const pool = { transaction() {
        return {
            async begin(level: number) { assert.equal(level, sql.ISOLATION_LEVEL.SERIALIZABLE); },
            async commit() {},
            async rollback() {},
            request() {
                const params: Record<string, any> = {};
                const request = {
                    input(key: string, _type: unknown, value: unknown) { params[key] = value; return request; },
                    async query(statement: string) {
                        if (statement.includes('DB_NAME()')) return { recordset: [{ db: 'MappedIn3DModels_STG', id: 2, sourceId: 1 }] };
                        if (statement.includes('sp_getapplock')) return { recordset: [{ lockStatus: 0 }] };
                        if (statement.includes('dbo.Providers WITH (UPDLOCK,HOLDLOCK)')) {
                            return { recordset: state.providerRevision ? [{ Revision: state.providerRevision }] : [] };
                        }
                        if (statement.includes('INSERT dbo.Providers')) {
                            state.providerRevision = params.revision;
                            return { recordset: [] };
                        }
                        if (statement.includes('FROM dbo.PlaceRegistry')) {
                            state.importTransactions++;
                            return { recordset: [{ PlaceId: id, AreaListID: 1, VN: 'Legacy place' }] };
                        }
                        if (/FROM dbo\.(MapReleaseChannels|ContentDrafts|AuditLogs)/.test(statement)) return { recordset: [] };
                        if (/INSERT dbo\.(ContentDrafts|AuditLogs)/.test(statement)) return { recordset: [] };
                        throw new Error('Unexpected fixture query');
                    },
                };
                return request;
            },
        };
    } };
    const repository = createPortalV3Repository({ pool: pool as unknown as sql.ConnectionPool, sql, site: 'default' });
    registerPortalV3Routes(app, { repository: { ...repository, async write(_kind, key, expected, value) {
        state.entityWrites++;
        return { id: key ?? id, revision: expected + 1, value };
    } }, requireAdmin, site: 'default' });
    const deps = { requireAdmin, sql, enabled: () => true, getDbConnection: async () => null };
    registerModelTemplatesRoutes(app, deps);
    registerAssetLibraryRoutes(app, deps);
    registerModelAssetRoutes(app, deps);
    registerServiceTemplateRoutes(app, { ...deps, repository: {} as ServiceTemplateRepository });

    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { state, async send(path: string, grants: string, body: unknown, method = 'POST') {
        const response = await fetch(origin + '/api/admin/' + path, {
            method, headers: { 'content-type': 'application/json', 'x-test-permissions': grants, origin },
            body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() };
    } };
}

test('entity writes distinguish new IDs from updates including legacy places at revision zero', async t => {
    const api = await serve(t);
    const path = 'v3/entities/place';
    const create = 'places:view,places:create';
    const edit = 'places:view,places:edit';
    const both = create + ',places:edit';
    const insert = { id: null, expectedRevision: 0, value: place };
    const update = { id, expectedRevision: 0, sourceHash: digest, value: place };
    assert.equal((await api.send(path, create, insert)).status, 200);
    assert.equal((await api.send(path, edit, update)).status, 200);
    assert.equal((await api.send(path, create, update)).status, 403);
    assert.equal((await api.send(path, edit, insert)).status, 403);
    assert.equal((await api.send(path, both, { ...insert, expectedRevision: 1 })).status, 400);
    assert.equal((await api.send(path, both, { ...update, expectedRevision: '0' })).status, 400);
    for (const [kind, value] of [['service', service], ['partner', partner], ['campaign', campaign]] as const) {
        const path = 'v3/entities/' + kind;
        const feature = kind + 's';
        assert.equal((await api.send(path, feature + ':view,' + feature + ':create', { ...insert, value })).status, 200);
        assert.equal((await api.send(path, feature + ':view,' + feature + ':edit', { id, expectedRevision: 1, value })).status, 200);
        assert.equal((await api.send(path, feature + ':view,' + feature + ':create', { id, expectedRevision: 1, value })).status, 403);
        assert.equal((await api.send(path, feature + ':view,' + feature + ':edit', { id, expectedRevision: 0, value })).status, 400);
    }
    assert.equal(api.state.entityWrites, 8);
});

test('provider writes cannot switch operations when a revision precondition fails', async t => {
    const api = await serve(t);
    const save = (action: string, expectedRevision: number) => api.send('v3/providers',
        'integrations:view,integrations:' + action, { expectedRevision, value: provider });
    assert.equal((await save('edit', 0)).status, 403);
    assert.equal((await save('edit', 1)).status, 409);
    assert.equal((await save('create', 0)).status, 200);
    assert.equal((await save('create', 0)).status, 409);
    assert.equal((await save('create', 1)).status, 403);
    assert.equal((await save('edit', 1)).status, 200);
    assert.equal(api.state.providerRevision, 2);
});

test('place import checks every validated row before preview and apply', async t => {
    const api = await serve(t);
    const create = 'places:view,places:create';
    const edit = 'places:view,places:edit';
    const both = create + ',places:edit';
    const header = 'place_id,name_vi\n';
    const insert = header + ',New place\n';
    const update = header + id + ',Updated legacy place\n';
    const mixed = update + ',New place\n';
    const preview = (grants: string, csv: string) => api.send('v3/place-import/preview', grants, { csv });
    const apply = (grants: string, csv: string, hash: string) => api.send('v3/place-import/apply', grants, { csv, digest: hash });
    assert.equal((await preview(create, update)).status, 403);
    assert.equal((await preview(edit, insert)).status, 403);
    assert.equal((await preview(create, mixed)).status, 403);
    assert.equal((await apply(edit, mixed, digest)).status, 403);
    assert.equal((await preview(create, header + 'invalid,New place')).status, 400);
    assert.equal(api.state.importTransactions, 0);
    for (const [grants, csv] of [[create, insert], [edit, update], [both, mixed]]) {
        const result = await preview(grants, csv);
        assert.equal(result.status, 200);
        assert.equal(result.body.ready, true);
        assert.equal((await apply(grants, csv, result.body.digest)).status, 200);
    }
});

test('kiosk writes authorize persisted existence while holding the lock through the upsert', async t => {
    const api = await serve(t);
    const save = (action: string) => api.send('kiosks/k1', 'kiosks:view,kiosks:' + action,
        { kioskId: 'ignored', displayName: 'Kiosk', originType: 'mappedinObject', originMappedinId: 'map-id' }, 'PUT');
    assert.equal((await save('edit')).status, 403);
    assert.equal((await save('create')).status, 200);
    assert.equal((await save('create')).status, 403);
    assert.equal((await save('edit')).status, 200);
    assert.equal(api.state.kioskWrites, 2);
    assert.equal(api.state.kioskCommits, 2);
    assert.equal(api.state.kioskRollbacks, 2);
});

test('upload metadata and template versions require the grant for their validated operation', async t => {
    const api = await serve(t);
    for (const [path, feature, fields] of [
        ['asset-library/upload', 'assets', { kind: 'photo', image: 'bad image' }],
        ['model-assets/upload', 'models', { file: 'bad model' }],
    ] as const) {
        const common = { idempotencyKey: id, label: 'Asset', licenseNote: 'Owned',
            originalFilename: feature === 'assets' ? 'asset.png' : 'asset.glb', ...fields };
        const send = (action: string, assetId: string | null, expectedRevision: unknown) =>
            api.send(path, feature + ':view,' + feature + ':' + action, { ...common, assetId, expectedRevision });
        assert.equal((await send('create', id, 1)).status, 403);
        assert.equal((await send('edit', null, 0)).status, 403);
        assert.equal((await send('create', null, 0)).status, 400); // Reaches file validation
        assert.equal((await send('edit', id, 1)).status, 400);
        assert.equal((await send('create', id, 0)).status, 400);
    }
    for (const method of ['preview', 'apply']) {
        const extras = method === 'apply' ? { idempotencyKey: id, previewSha256: digest } : {};
        const send = (action: string, expectedVersion: number) => api.send('model-templates/' + method,
            'models:view,models:' + action, { ...template, ...extras, expectedVersion });
        assert.equal((await send('create', 1)).status, 403);
        assert.equal((await send('edit', 0)).status, 403);
        assert.equal((await send('create', 0)).body.code, 'DATABASE_UNAVAILABLE');
        assert.equal((await send('edit', 1)).body.code, 'DATABASE_UNAVAILABLE');
    }
});

test('service template validation preview works for either writer and requires a write grant', async t => {
    const api = await serve(t);
    const preview = (grants: string) => api.send('v3/service-templates/preview', grants,
        { label: 'Shuttle', capacityUnit: 'seat', value: service });
    assert.equal((await preview('services:view')).status, 403);
    assert.equal((await preview('services:view,services:create')).status, 200);
    assert.equal((await preview('services:view,services:edit')).status, 200);
});
