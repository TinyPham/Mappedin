import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import test, {type TestContext} from 'node:test';
import express from 'express';
import sql from 'mssql';
import {hashJson} from '../releases/manifest';
import {emptyRuntimeConfigData} from '../runtimeConfig/runtimeConfigDraft';
import {registerRuntimeConfigRoutes} from '../runtimeConfig/runtimeConfigRoutes';
import {registerStagingPublicationRoutes} from './stagingPublicationRoutes';

const base = '/api/admin/staging-publications/versions';
const templateId = '11111111-1111-4111-8111-111111111111';
const assetId = '22222222-2222-4222-8222-222222222222';
const otherId = '33333333-3333-4333-8333-333333333333';
const bytes = Buffer.from('model fixture');
const sha256 = createHash('sha256').update(bytes).digest('hex');
const pin = {assetId, revision: 1, sha256};
const modelAsset = {...pin, format: 'glb', sizeBytes: bytes.length};
const template = {templateId, version: 3, name: 'Published cart', group: 'Ground equipment', unit: 'm',
    upAxis: 'Y', defaultScale: [1, 2, 3], legacyAvailableModelsId: 71, subCategoryIds: [14],
    thumbnail: null, modelAsset: pin, note: 'Checked', restoredFromVersion: null};
const templateSha256 = hashJson(template);
const data = {...emptyRuntimeConfigData(), scoped: {categories: {'14': {theme: 'nightblue'}}}};
const manifest = {schemaVersion: 1, assets: [modelAsset],
    templates: [{templateId, version: 3, templateSha256, modelAsset: pin}],
    runtime: {draftRevision: 0, dataSha256: hashJson(data), data}};

async function setup(t: TestContext) {
    const app = express();
    app.use(express.json());
    const statements: string[] = [];
    const storedManifest = {Revision: 5, ManifestJson: JSON.stringify(manifest), ManifestSha256: hashJson(manifest)};
    const {templateId, version, note, restoredFromVersion, thumbnail, subCategoryIds, ...fields} = template;
    const storedTemplate = {templateId, version, note, restoredFromVersion, documentJson: JSON.stringify(fields),
        subCategoriesJson: JSON.stringify(subCategoryIds.map(id => ({id}))), assetId: thumbnail,
        versionSha256: templateSha256, createdAt: new Date(), createdBy: 'operator', previewSha256: 'b'.repeat(64)};
    const storedAsset = {...modelAsset, decision: 'approve', reportJson: '{"status":"checked"}', createdAt: new Date()};
    const storedBytes = {...modelAsset, bytes};
    let enabled = true;
    let db = 'MappedIn3DModels_STG';
    const transaction = {
        async begin() {}, async commit() {}, async rollback() {},
        request() {
            const args: Record<string, unknown> = {};
            return {
                input(name: string, _type: unknown, value: unknown) { args[name] = value; return this; },
                async query(statement: string) {
                    statements.push(statement);
                    if (statement.includes('DB_NAME()')) return {recordset: [{db, id: 2, sourceId: 1}]};
                    if (statement.includes('sp_getapplock')) return {recordset: [{lockStatus: 0}]};
                    if (statement.includes('OBJECT_ID')) return {recordset: [{head: 1, versions: 2, heads: 3,
                        revisions: 4, reviews: 5, memberships: 6, assetHeads: 7, assetRevisions: 8, assetReviews: 9,
                        modelHeads: 10, modelRevisions: 11, modelReviews: 12}]};
                    if (statement.includes('FROM dbo.MapPreviewState')) return {recordset: [{Revision: 5}]};
                    if (statement.includes('FROM dbo.MapPreviewVersions'))
                        return {recordset: args.revision === 5 || statement.includes('TOP (100)')
                            ? [{...storedManifest, CreatedAt: new Date()}] : []};
                    if (statement.includes('FROM dbo.ModelTemplateVersions')) {
                        assert.equal(args.templateId, templateId);
                        assert.equal(args.version, version);
                        return {recordset: [storedTemplate]};
                    }
                    if (statement.includes('FROM dbo.ModelAssetVersions')) {
                        assert.equal(args.id, assetId);
                        if (statement.includes('Bytes AS bytes')) {
                            assert.equal(args.revision, pin.revision);
                            return {recordset: [storedBytes]};
                        }
                        return {recordset: [{...storedAsset, revision: 2}, storedAsset]};
                    }
                    throw Error(`Unexpected query ${statement}`);
                },
            };
        },
    };
    const deps: Parameters<typeof registerStagingPublicationRoutes>[1] = {sql, enabled: () => enabled,
        requireAdmin(req, res, next) {
            if (!req.headers.authorization) return void res.sendStatus(401);
            Object.assign(req, {admin: {sub:'fixture', role:'admin'}, adminAuthMode:'database', adminAccount:{}});
            next();
        },
        async getDbConnection() { return {transaction: () => transaction} as unknown as sql.ConnectionPool; }};
    registerStagingPublicationRoutes(app, deps);
    registerRuntimeConfigRoutes(app, deps);
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const path = `${base}/5/templates/${templateId}`;
    const origin = `http://127.0.0.1:${address.port}`;
    const get = (url = path, options: RequestInit = {headers: {authorization: 'test'}}) =>
        fetch(`${origin}${url}`, options);
    return {get, origin, path, statements, storedManifest, storedTemplate, storedAsset, storedBytes,
        disable() { enabled = false; }, useSource() { db = 'MappedIn3DModels'; },
        setManifest(value: object) { storedManifest.ManifestJson = JSON.stringify(value);
            storedManifest.ManifestSha256 = hashJson(value); }};
}

test('runtime and registry reads use the stored digest of manifests predating template pins', async t => {
    const f = await setup(t);
    const legacy = {schemaVersion: 1, assets: [modelAsset], runtime: manifest.runtime};
    const manifestSha256 = hashJson(legacy);
    f.setManifest(legacy);
    for (const path of ['/api/admin/staging-publications', `${base}/5/runtime`, `${base}/5`]) {
        const response = await f.get(path);
        assert.equal(response.status, 200);
        assert.equal((await response.json()).manifestSha256, manifestSha256);
    }
});

test('published scoped runtime preview verifies the exact digest, origin and selected context', async t => {
    const f = await setup(t);
    const path = '/api/admin/runtime-config/hierarchy/published-preview';
    const body = {publicationRevision:5, manifestSha256:hashJson(manifest), context:{categoryId:'14'}};
    const post = (request = body, origin = f.origin) => f.get(path, {method:'POST',
        headers:{authorization:'test', 'content-type':'application/json', origin}, body:JSON.stringify(request)});
    assert.equal((await post(body, 'https://staging.invalid')).status, 403);
    assert.equal((await post({...body, context:{categoryId:'014'}})).status, 400);
    const response = await post();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const result = await response.json();
    assert.equal(result.mode, 'staging-published-runtime-hierarchy');
    assert.equal(result.manifestSha256, body.manifestSha256);
    assert.deepEqual(result.result.effective.theme, {value:'nightblue', source:'category:14'});
    const mismatch = await post({...body, manifestSha256:'0'.repeat(64)});
    assert.equal(mismatch.status, 409);
    assert.equal((await mismatch.json()).code, 'RUNTIME_PUBLICATION_MISMATCH');
    assert.ok(f.statements.every(statement => !/\b(?:INSERT|UPDATE|DELETE|MERGE)\b/i.test(statement)));
});

test('published template reads the exact stored revision and returns hashed metadata', async t => {
    const f = await setup(t);
    const response = await f.get();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {mode: 'staging-published-template', publicRuntimeAllowed: false,
        publicationRevision: 5, manifestSha256: hashJson(manifest), templateSha256, template, modelAsset});
    assert.ok(f.statements.every(statement => !/\b(?:INSERT|UPDATE|DELETE|MERGE)\b/i.test(statement)));
    assert.doesNotMatch(f.statements.join('\n'), /FROM dbo\.MapPreviewState/);
});

test('published template rejects missing revisions, unpinned IDs and legacy manifests without templates', async t => {
    const f = await setup(t);
    const missingPublication = await f.get(`${base}/4/templates/${templateId}`);
    assert.equal(missingPublication.status, 404);
    assert.equal((await missingPublication.json()).code, 'PUBLICATION_NOT_FOUND');
    const missingTemplate = await f.get(`${base}/5/templates/${otherId}`);
    assert.equal(missingTemplate.status, 404);
    assert.equal((await missingTemplate.json()).code, 'PUBLICATION_TEMPLATE_NOT_FOUND');
    f.setManifest({schemaVersion: 1, assets: [modelAsset], runtime: manifest.runtime});
    const legacy = await f.get();
    assert.equal(legacy.status, 404);
    assert.equal((await legacy.json()).code, 'PUBLICATION_TEMPLATE_NOT_FOUND');
});

test('published template fails closed for each integrity mismatch', async t => {
    const cases = [
        ['manifest hash', 'PUBLICATION_INTEGRITY', f => { f.storedManifest.ManifestSha256 = 'f'.repeat(64); }],
        ['publication identity', 'PUBLICATION_INTEGRITY', f => { f.storedManifest.Revision = 6; }],
        ['template metadata', 'WP12_TEMPLATE_INTEGRITY', f => { f.storedTemplate.subCategoriesJson = '[{"id":15}]'; }],
        ['template pin hash', 'PUBLICATION_TEMPLATE_INTEGRITY', f => f.setManifest({...manifest,
            templates: [{...manifest.templates[0], templateSha256: 'f'.repeat(64)}]})],
        ['pin binding', 'PUBLICATION_TEMPLATE_INTEGRITY', f => f.setManifest({...manifest,
            templates: [{...manifest.templates[0], modelAsset: {...pin, revision: 2}}]})],
        ['missing asset pin', 'PUBLICATION_TEMPLATE_ASSET_NOT_PINNED', f => f.setManifest({...manifest, assets: []})],
        ['approval', 'PUBLICATION_ASSET_NOT_APPROVED', f => { f.storedAsset.decision = 'reject'; }],
        ['asset metadata', 'PUBLICATION_ASSET_INTEGRITY', f => f.setManifest({...manifest,
            assets: [{...modelAsset, format: 'gltf'}]})],
        ['asset bytes', 'WP11_MODEL_INTEGRITY', f => { f.storedBytes.bytes = Buffer.alloc(bytes.length); }],
    ] as const satisfies readonly [string, string, (f: Awaited<ReturnType<typeof setup>>) => void][];
    for (const [label, code, mutate] of cases) await t.test(label, async t => {
        const f = await setup(t);
        mutate(f);
        const response = await f.get();
        assert.equal(response.status, 409);
        assert.equal((await response.json()).code, code);
    });
});

test('published template requires admin auth, staging and canonical URL parameters', async t => {
    const f = await setup(t);
    assert.equal((await f.get(f.path, {})).status, 401);
    assert.equal((await f.get(`${f.path}?latest=1`)).status, 400);
    assert.equal((await f.get(`${base}/05/templates/${templateId}`)).status, 400);
    assert.equal((await f.get(`${base}/5/templates/latest`)).status, 400);
    assert.equal((await f.get(f.path, {method: 'POST', headers: {authorization: 'test'}})).status, 404);
    assert.deepEqual(f.statements, []);
    f.useSource();
    const source = await f.get();
    assert.equal(source.status, 503);
    assert.equal((await source.json()).code, 'STAGING_ONLY');
    f.disable();
    const disabled = await f.get();
    assert.equal(disabled.status, 503);
    assert.equal((await disabled.json()).code, 'PUBLICATION_DISABLED');
});
