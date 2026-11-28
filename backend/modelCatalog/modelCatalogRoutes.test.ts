import assert from 'node:assert/strict';
import test from 'node:test';
import type { Application, RequestHandler } from 'express';
import sql from 'mssql';
import { registerModelCatalogRoutes } from './modelCatalogRoutes';

function stagingPool(database = 'MappedIn3DModels_STG', failure?: Error, sourceId = 1) {
    const statements: string[] = [];
    const transaction: string[] = [];
    const tx = {
        async begin(level: number) {
            assert.equal(level, sql.ISOLATION_LEVEL.SERIALIZABLE);
            transaction.push('begin');
        },
        async commit() { transaction.push('commit'); },
        async rollback() { transaction.push('rollback'); },
        request() {
            return { async query(statement: string) {
                statements.push(statement);
                if (statements.length === 1) {
                    assert.match(statement, /DB_NAME\(\)/);
                    return { recordset: [{ db: database, id: 2, sourceId }] };
                }
                if (failure) throw failure;
                assert.match(statement, /FROM \[dbo\]\.\[AvailableModels\]/);
                assert.match(statement, /FROM \[dbo\]\.\[Models3D\]/);
                assert.match(statement, /WHERE \[IsDeleted\]\s*=\s*0/);
                assert.doesNotMatch(statement, /\b(?:INSERT|UPDATE|DELETE|ALTER|EXEC|INTO)\b/i);
                return { recordsets: [
                    [{ id: 42, name: 'Cart', fileName: 'cart.glb', active: true }],
                    [{ uuid: 'cart', modelUrl: '/Model3D/cart.glb', floorId: 'F1', displayWebsite: true }]
                ] };
            } };
        }
    };
    return { pool: { transaction: () => tx } as unknown as sql.ConnectionPool, statements, transaction };
}

function route(pool: sql.ConnectionPool | null, enabled = true) {
    const routes = new Map<string, RequestHandler>();
    const requireAdmin: RequestHandler = (_req, _res, next) => next();
    const app = { get(path: string, middleware: RequestHandler, handler: RequestHandler) {
        assert.equal(middleware, requireAdmin);
        routes.set(path, handler);
    } } as unknown as Application;
    let connections = 0;
    registerModelCatalogRoutes(app, {
        requireAdmin, enabled: () => enabled,
        async getDbConnection() { connections++; return pool; }
    });
    assert.deepEqual([...routes.keys()], ['/api/admin/model-catalog']);
    return {
        get connections() { return connections; },
        async read(query: Record<string, unknown> = {}) {
            const output = { status: 200, cacheControl: '', body: null as any };
            const res = {
                setHeader(name: string, value: string) {
                    if (name.toLowerCase() === 'cache-control') output.cacheControl = value;
                },
                status(code: number) { output.status = code; return res; },
                json(body: unknown) { output.body = body; }
            };
            await routes.get('/api/admin/model-catalog')({ query } as never, res as never, () => {});
            return output;
        }
    };
}

test('registers only the admin GET and returns a no-store guarded catalog from both tables', async () => {
    const staging = stagingPool();
    const output = await route(staging.pool).read();
    assert.equal(output.status, 200);
    assert.equal(output.cacheControl, 'no-store');
    assert.equal(output.body.readOnly, true);
    assert.equal(output.body.publishAllowed, false);
    assert.equal(output.body.templates[0].id, 42);
    assert.equal(output.body.instances[0].templateMatch.templateId, 42);
    assert.equal(staging.statements.length, 2);
    assert.deepEqual(staging.transaction, ['begin', 'commit']);
});

test('blocks disabled or scoped requests before requesting a connection', async () => {
    const disabled = route(null, false);
    const disabledOutput = await disabled.read();
    assert.equal(disabledOutput.status, 503);
    assert.equal(disabledOutput.body.code, 'WP12_DISABLED');
    assert.equal(disabled.connections, 0);
    const enabled = route(null);
    assert.equal((await enabled.read({ sourceKey: 'other' })).status, 400);
    assert.equal(enabled.connections, 0);
    assert.equal((await enabled.read()).body.code, 'DATABASE_UNAVAILABLE');
});

test('rejects a source database or staging name with source identity before any catalog query', async () => {
    for (const staging of [stagingPool('MappedIn3DModels'), stagingPool('MappedIn3DModels_STG', undefined, 2)]) {
        const output = await route(staging.pool).read();
        assert.equal(output.status, 503);
        assert.equal(output.body.code, 'STAGING_ONLY');
        assert.equal(staging.statements.length, 1);
        assert.deepEqual(staging.transaction, ['begin', 'rollback']);
    }
});

test('rolls back failed reads and returns a generic response without SQL details', async () => {
    const staging = stagingPool(undefined, new Error('private database detail'));
    const output = await route(staging.pool).read();
    assert.equal(output.status, 500);
    assert.equal(output.body.code, 'WP12_FAILED');
    assert.doesNotMatch(JSON.stringify(output.body), /private database detail/);
    assert.deepEqual(staging.transaction, ['begin', 'rollback']);
});
