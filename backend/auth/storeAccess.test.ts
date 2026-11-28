import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import express, { type RequestHandler } from 'express';
import sql from 'mssql';
import { readStoreRights, registerStoreAccessRoutes } from './storeAccess';

const first = '11111111-1111-4111-8111-11111111111a';
const second = '22222222-2222-4222-8222-22222222222b';
const groupId = '33333333-3333-4333-8333-33333333333c';
const group = { id: groupId, name: 'Terminal 1', revision: 2, placeIds: [first] };
const base = '/api/admin/v3/store-access';
const rows = (...recordset: object[]) => ({ recordset });
type Query = (statement: string, params: Record<string, unknown>) => ReturnType<typeof rows>;

function context(query: Query) {
    return {
        request() {
            const params: Record<string, unknown> = {};
            const request = {
                input(name: string, _type: unknown, value: unknown) {
                    params[name] = value;
                    return request;
                },
                async query(statement: string) { return query(statement, params); }
            };
            return request;
        }
    };
}

async function serve(t: TestContext, execute: Query, actorIsCurrent = true) {
    const locks: string[] = [];
    const outcomes: string[] = [];
    const pool = { transaction() {
        let acquired = false;
        return {
            async begin(level: number) { assert.equal(level, sql.ISOLATION_LEVEL.SERIALIZABLE); },
            async commit() { outcomes.push('commit'); },
            async rollback() { outcomes.push('rollback'); },
            ...context((statement, params) => {
                if (statement.startsWith('SELECT DB_NAME()')) {
                    return rows({ db: 'MappedIn3DModels_STG', id: 2, sourceId: 1 });
                }
                if (statement.includes('sp_getapplock')) {
                    assert.match(statement, /@Resource=N'WP05:site:default'/);
                    locks.push(statement.match(/@LockMode=N'(Exclusive|Shared)'/)![1]);
                    acquired = true;
                    return rows({ lockStatus: 0 });
                }
                assert.ok(acquired);
                if (statement.includes('MustChangePassword')) {
                    assert.match(statement, /IsActive\s*=\s*1[\s\S]*TokenVersion\s*=\s*@actorVersion/);
                    assert.deepEqual(params, { actorId: 1, actorVersion: 3 });
                    return actorIsCurrent ? rows({ Id: 1 }) : rows();
                }
                return execute(statement, params);
            })
        };
    } };
    const requireAdmin: RequestHandler = (req, res, next) => {
        const principal = req.get('x-test-principal') ?? 'db-admin';
        if (principal === 'anonymous') { res.sendStatus(401); return; }
        Object.assign(req, {
            adminAuthMode: principal === 'legacy' ? 'legacy' : 'database',
            adminAccount: { id: 1, role: principal === 'operator' ? 'operator' : 'admin', isActive: true, tokenVersion: 3,
                passwordHash: 'hash-must-not-escape' }
        });
        next();
    };
    const app = express();
    app.use(express.json());
    registerStoreAccessRoutes(app, { pool: pool as unknown as sql.ConnectionPool, sql, requireAdmin });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo)?.port ?? await new Promise<number>(resolve =>
        server.once('listening', () => resolve((server.address() as AddressInfo).port)))}`;
    const request = (path: string, body?: object, headers: Record<string, string> = {}) => fetch(origin + base + path, body === undefined
        ? { headers } : { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers }, body: JSON.stringify(body) });
    return { request, locks, outcomes };
}

test('effective rights union direct and group actions and preserve view-only places', async () => {
    const tx = context((statement, params) => {
        assert.deepEqual(params, { operatorId: 14 });
        assert.match(statement, /dbo\.AdminUsers[\s\S]*IsActive\s*=\s*1/);
        assert.match(statement, /PlaceAccessRestricted/);
        assert.match(statement, /dbo\.StoreAccessPlaceGrants/);
        assert.match(statement, /dbo\.StoreAccessGroupGrants[\s\S]*dbo\.StoreGroupMembers/);
        return rows({ PlaceId: first.toUpperCase(), ActionMask: 3 }, { PlaceId: first, ActionMask: 4 },
            { PlaceId: second, ActionMask: 0 });
    });
    const rights = await readStoreRights(tx as unknown as sql.Transaction, sql, 14);
    assert.deepEqual(rights, new Map([
        [first, new Set(['place:edit', 'campaign:submit', 'campaign:publish'])], [second, new Set()]
    ]));
    assert.equal((await readStoreRights(context(() => rows()) as unknown as sql.Transaction, sql, 14)).size, 0);
});

test('store access routes require a current database administrator and an explicit same-origin write', async t => {
    const { request, locks, outcomes } = await serve(t, () => assert.fail('Unauthorised request reached store access queries'), false);
    for (const principal of ['anonymous', 'legacy', 'operator']) {
        assert.equal((await request('/catalog', undefined, { 'x-test-principal': principal })).status,
            principal === 'anonymous' ? 401 : 403);
    }
    for (const headers of [{ origin: '' }, { origin: 'https://another.example' }, { 'sec-fetch-site': 'same-site' }]) {
        assert.equal((await request('/groups', {}, headers)).status, 403);
    }
    assert.deepEqual(locks, []);
    assert.equal((await request('/catalog')).status, 403);
    assert.deepEqual(outcomes, ['rollback']);
});

test('catalog returns named places and ordered member IDs through the shared transaction lock', async t => {
    const { request, locks } = await serve(t, statement => {
        if (statement.includes('JOIN dbo.AreaList')) return rows({ PlaceId: first.toUpperCase(), Name: 'Coffee' });
        if (statement.includes('FROM dbo.StoreGroups')) {
            return rows({ GroupId: groupId, Name: group.name, Revision: 2, PlaceId: first.toUpperCase() },
                { GroupId: second, Name: 'Empty', Revision: 1, PlaceId: null });
        }
        return assert.fail(statement);
    });
    const response = await request('/catalog');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
        places: [{ id: first, name: 'Coffee' }], groups: [group, { id: second, name: 'Empty', revision: 1, placeIds: [] }]
    });
    assert.deepEqual(locks, ['Shared']);
});

test('account scope reads and writes use token version CAS and audit only scope data', async t => {
    const scopes = [{ targetType: 'group', targetId: groupId, actions: ['campaign:publish'] },
        { targetType: 'place', targetId: first, actions: [] }];
    const calls: string[] = [];
    const { request, locks, outcomes } = await serve(t, (statement, params) => {
        if (statement.includes('SELECT Id, Role')) return rows({ Id: 14, Role: 'operator', PlaceAccessRestricted: false, TokenVersion: 5 });
        if (statement.includes('SELECT PlaceId AS TargetId')) return rows();
        if (statement.includes('AS MissingTarget')) return rows({ MissingTarget: false });
        if (statement.includes('UPDATE dbo.AdminUsers')) {
            assert.match(statement, /TokenVersion\s*=\s*TokenVersion\s*\+\s*1[\s\S]*TokenVersion\s*=\s*@expectedRevision/);
            assert.deepEqual(params, { accountId: 14, expectedRevision: 5, restricted: true });
            calls.push('revoke');
            return rows({ TokenVersion: 6 });
        }
        if (statement.includes('DELETE FROM dbo.StoreAccessPlaceGrants')) {
            assert.match(statement, /INSERT dbo\.StoreAccessPlaceGrants[\s\S]*INSERT dbo\.StoreAccessGroupGrants/);
            assert.deepEqual(JSON.parse(params.grants as string), [
                { targetType: 'group', targetId: groupId, actionMask: 4 }, { targetType: 'place', targetId: first, actionMask: 0 }
            ]);
            calls.push('grants');
            return rows();
        }
        if (statement.includes('INSERT dbo.StoreAccessAudit')) {
            assert.equal(params.actorId, 1);
            assert.equal(params.accountId, 14);
            assert.deepEqual(JSON.parse(params.beforeJson as string), { restricted: false, revision: 5, grants: [] });
            assert.deepEqual(JSON.parse(params.afterJson as string), { restricted: true, revision: 6, grants: scopes });
            calls.push('audit');
            return rows();
        }
        return assert.fail(statement);
    });
    assert.deepEqual(await (await request('/accounts/14')).json(), { restricted: false, revision: 5, grants: [] });
    const stale = await request('/accounts/14', { restricted: true, expectedRevision: 4, grants: scopes });
    assert.equal(stale.status, 409);
    assert.deepEqual(calls, []);
    const response = await request('/accounts/14', { restricted: true, expectedRevision: 5, grants: scopes });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { restricted: true, revision: 6, grants: scopes });
    assert.deepEqual(calls, ['revoke', 'grants', 'audit']);
    assert.deepEqual(locks, ['Shared', 'Exclusive', 'Exclusive']);
    assert.deepEqual(outcomes, ['commit', 'rollback', 'commit']);
});

test('group membership edits CAS the group and revoke restricted accounts before audit and commit', async t => {
    const calls: string[] = [];
    const { request, outcomes } = await serve(t, (statement, params) => {
        if (statement.includes('FROM dbo.StoreGroups')) return rows({ GroupId: groupId, Name: group.name, Revision: 2, PlaceId: first });
        if (statement.includes('AS MissingTarget')) return rows({ MissingTarget: false });
        if (statement.includes('UPDATE dbo.StoreGroups')) {
            assert.match(statement, /WHERE GroupId\s*=\s*@groupId AND Revision\s*=\s*@expectedRevision/);
            assert.equal(params.expectedRevision, 2);
            calls.push('group');
            return rows({ Revision: 3 });
        }
        if (statement.includes('DELETE FROM dbo.StoreGroupMembers')) {
            assert.deepEqual(JSON.parse(params.placeIds as string), [second]);
            calls.push('members');
            return rows();
        }
        if (statement.includes('UPDATE a')) {
            assert.match(statement, /TokenVersion\s*=\s*a\.TokenVersion\s*\+\s*1[\s\S]*dbo\.StoreAccessGroupGrants[\s\S]*PlaceAccessRestricted\s*=\s*1/);
            calls.push('revoke');
            return rows();
        }
        if (statement.includes('INSERT dbo.StoreAccessAudit')) {
            assert.equal(params.accountId, null);
            assert.equal(params.groupId, groupId);
            assert.deepEqual(JSON.parse(params.beforeJson as string), group);
            assert.deepEqual(JSON.parse(params.afterJson as string), { ...group, revision: 3, placeIds: [second] });
            calls.push('audit');
            return rows();
        }
        return assert.fail(statement);
    });
    const response = await request('/groups', { id: groupId.toUpperCase(), expectedRevision: 2, name: ' Terminal 1 ', placeIds: [second] });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ...group, revision: 3, placeIds: [second] });
    assert.deepEqual(calls, ['group', 'members', 'revoke', 'audit']);
    assert.deepEqual(outcomes, ['commit']);
});

test('creating an empty named group starts at revision one and audits the new group', async t => {
    let createdId: unknown;
    let audited = false;
    const { request, outcomes } = await serve(t, (statement, params) => {
        if (statement.includes('INSERT dbo.StoreGroups')) {
            assert.match(statement, /VALUES\(@groupId,@name,1\)/);
            assert.equal(params.name, 'Terminal 2');
            createdId = params.groupId;
            return rows({ Revision: 1 });
        }
        if (statement.includes('INSERT dbo.StoreAccessAudit')) {
            assert.equal(params.groupId, createdId);
            assert.equal(params.beforeJson, null);
            assert.deepEqual(JSON.parse(params.afterJson as string), { id: createdId, name: 'Terminal 2', revision: 1, placeIds: [] });
            audited = true;
            return rows();
        }
        return assert.fail(statement);
    });
    const response = await request('/groups', { expectedRevision: 0, name: 'Terminal 2', placeIds: [] });
    assert.equal(response.status, 200);
    assert.match(createdId as string, /^[0-9a-f-]{36}$/);
    assert.deepEqual(await response.json(), { id: createdId, name: 'Terminal 2', revision: 1, placeIds: [] });
    assert.equal(audited, true);
    assert.deepEqual(outcomes, ['commit']);
});

test('an audit failure rolls back a scope replacement and its version revocation', async t => {
    const calls: string[] = [];
    const { request, outcomes } = await serve(t, statement => {
        if (statement.includes('SELECT Id, Role')) return rows({ Id: 14, Role: 'operator', PlaceAccessRestricted: false, TokenVersion: 5 });
        if (statement.includes('SELECT PlaceId AS TargetId')) return rows({ TargetId: first, TargetType: 'place', ActionMask: 5 });
        if (statement.includes('UPDATE dbo.AdminUsers')) {
            calls.push('revoke');
            return rows({ TokenVersion: 6 });
        }
        if (statement.includes('DELETE FROM dbo.StoreAccessPlaceGrants')) {
            calls.push('replace');
            return rows();
        }
        if (statement.includes('INSERT dbo.StoreAccessAudit')) {
            const error = new Error('SQL details must not escape');
            throw error;
        }
        return assert.fail(statement);
    });
    const response = await request('/accounts/14', { restricted: true, expectedRevision: 5, grants: [] });
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { code: 'STORE_ACCESS_UNAVAILABLE', error: 'Store access service unavailable.' });
    assert.deepEqual(calls, ['revoke', 'replace']);
    assert.deepEqual(outcomes, ['rollback']);
});

test('invalid targets, duplicate members and unknown actions are rejected without writes', async t => {
    const { request, outcomes } = await serve(t, statement => {
        if (statement.includes('AS MissingTarget')) return rows({ MissingTarget: true });
        return assert.fail(statement);
    });
    for (const placeIds of [[first, first.toUpperCase()], ['not-a-UUID'], [first]]) {
        assert.equal((await request('/groups', { expectedRevision: 0, name: 'New', placeIds })).status, 400);
    }
    assert.equal((await request('/accounts/14', { restricted: true, expectedRevision: 5,
        grants: [{ targetType: 'place', targetId: first, actions: ['campaign:delete'] }] })).status, 400);
    assert.deepEqual(outcomes, ['rollback']);
});
