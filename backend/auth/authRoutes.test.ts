import assert from 'node:assert/strict';
import express from 'express';
import { createScryptPasswordHash, registerAuthRoutes, requireAdmin, verifyPassword, configureOperatorAccess } from './index';
import { canAccessPortal, scopedInitialData } from './portalPermissions';

// Substitute only persistence; exercise real HTTP routes, password hashing and JWT cookies.
const store = require('./adminUserRepository');
async function run(enabled: boolean) {
    const account = {
        id: 42, username: 'portal-test', role: 'admin', isActive: true, permissions: ['services:view'],
        passwordHash: createScryptPasswordHash('Initial-Password-2026!'),
        tokenVersion: 1, mustChangePassword: false, failedLoginAttempts: 0, lockoutEnd: null
    };
    let created: any = null;
    const writeActorIds: number[] = [];
    const historyQueries: Array<[number, number, number | undefined]> = [];
    const permissionEvent = {
        id: 3, actorId: 42, targetId: 43, eventType: 'change', occurredAt: '2026-11-28T03:04:05.006Z',
        beforePermissions: ['services:view'], afterPermissions: ['services:edit', 'services:view']
    };
    let historyError: Error | undefined;
    const replacements = {
        listAdminUsers: async () => [{ ...account }, ...(created ? [{ ...created }] : [])],
        listAdminUserPermissionHistory: async (id: number, limit: number, beforeId?: number) => {
            historyQueries.push([id, limit, beforeId]);
            if (historyError) throw historyError;
            return { items: [permissionEvent], nextBeforeId: 3 };
        },
        createOperator: async (username: string, passwordHash: string, permissions: string[], actorId: number) => {
            writeActorIds.push(actorId);
            created = { ...account, id: 43, username, passwordHash, permissions, role: 'operator',
                tokenVersion: 1, isActive: true, mustChangePassword: true };
            return { ...created };
        },
        updateOperator: async (id: number, version: number, permissions: string[], isActive: boolean, actorId: number) => {
            writeActorIds.push(actorId);
            if (id !== created?.id || version !== created.tokenVersion) return null;
            Object.assign(created, { permissions, isActive, tokenVersion: version + 1 });
            return { ...created };
        },
        resetOperatorPassword: async (id: number, version: number, passwordHash: string) => {
            if (id !== created?.id || version !== created.tokenVersion) return null;
            Object.assign(created, { passwordHash, mustChangePassword: true, tokenVersion: version + 1 });
            return { ...created };
        },
        adminUserStoreAvailable: async () => true,
        ensureLegacyAdminBootstrap: async () => false,
        getAdminUserByUsername: async (username: string) => username === account.username ? { ...account } : null,
        getAdminUserById: async (id: number) => id === account.id ? { ...account } : id === created?.id ? { ...created } : null,
        recordAdminLoginSuccess: async () => ({ ...account }),
        recordAdminLoginFailure: async () => ({ ...account }),
        changeAdminPassword: async (_id: number, passwordHash: string) => {
            account.passwordHash = passwordHash;
            account.tokenVersion++;
            account.mustChangePassword = false;
            return { ...account };
        }
    };
    const originals = Object.fromEntries(Object.keys(replacements).map(key => [key, store[key]]));
    Object.assign(store, replacements);
    const oldEnv = { NODE_ENV: process.env.NODE_ENV, JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET, ADMIN_USERNAME: process.env.ADMIN_USERNAME, ADMIN_PASSWORD_HASH: process.env.ADMIN_PASSWORD_HASH };
    process.env.NODE_ENV = 'development';
    process.env.JWT_ACCESS_SECRET = 'isolated-http-test-secret-with-32-characters';
    const app = express();
    app.use(express.json());
    if (enabled) configureOperatorAccess(canAccessPortal);
    registerAuthRoutes(app);
    app.get('/protected', requireAdmin, (_req, res) => res.json({ ok: true }));
    app.get('/api/init-data', requireAdmin, (req, res) => {
        const data = { categories: [1], floors: [2], locations: { x: 3 }, languages: ['vi'] };
        const identity = (req as any).adminAccount;
        res.json(identity.role === 'operator' ? scopedInitialData(data, identity.permissions) : data);
    });
    app.use('/api/admin/v3/entities/service', requireAdmin, (_req, res) => res.json({ ok: true }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.on('listening', resolve));
    const address = server.address() as { port: number };
    const base = `http://127.0.0.1:${address.port}`;
    const post = (path: string, data: unknown, cookie = '') => fetch(base + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify(data)
    });
    try {
        assert.equal((await fetch(base + '/protected')).status, 401);
        assert.equal((await post('/api/auth/login', { username: account.username, password: 'incorrect' })).status, 401);
        const login = await post('/api/auth/login', { username: account.username, password: 'Initial-Password-2026!' });
        assert.equal(login.status, 200);
        const session = await login.json() as any;
        assert.equal(session.authMode, 'database');
        assert.equal(session.accountManagement, enabled);
        assert.equal(session.username, account.username);
        assert.equal(session.passwordHash, undefined);
        const cookieHeader = login.headers.get('set-cookie')!;
        assert.match(cookieHeader, /HttpOnly/i);
        const oldCookie = cookieHeader.split(';')[0];
        assert.equal((await fetch(base + '/protected', { headers: { cookie: oldCookie } })).status, 200);
        const me = await fetch(base + '/api/auth/me', { headers: { cookie: oldCookie } });
        assert.equal((await me.json() as any).accountManagement, enabled);
        if (!enabled) {
            assert.equal((await fetch(base + '/api/auth/users', { headers: { cookie: oldCookie } })).status, 404);
            assert.equal((await fetch(base + '/api/auth/users/43/permission-history', { headers: { cookie: oldCookie } })).status, 404);
            account.role = 'operator';
            assert.equal((await fetch(base + '/api/init-data', { headers: { cookie: oldCookie } })).status, 403);
        }
        const changed = await post('/api/auth/change-password', {
            currentPassword: 'Initial-Password-2026!', newPassword: 'Changed-Password-2026!'
        }, oldCookie);
        assert.equal(changed.status, 200);
        assert.equal((await changed.json() as any).accountManagement, enabled);
        assert.equal(await verifyPassword('Changed-Password-2026!', account.passwordHash), true);
        assert.equal(account.tokenVersion, 2);
        assert.equal((await fetch(base + '/api/auth/me', { headers: { cookie: oldCookie } })).status, 401);
        const newCookie = changed.headers.get('set-cookie')!.split(';')[0];
        assert.equal((await fetch(base + '/protected', { headers: { cookie: newCookie } })).status, enabled ? 200 : 403);
        if (!enabled) return;
        assert.equal((await post('/api/auth/login', { username: account.username, password: 'Initial-Password-2026!' })).status, 401);
        const users = '/api/auth/users';
        const accountPost = (path: string, body: unknown, origin = base) => fetch(base + path, {
            method: 'POST', headers: { 'Content-Type': 'application/json', cookie: newCookie, origin },
            body: JSON.stringify(body)
        });
        const list = await fetch(base + users, { headers: { cookie: newCookie } });
        assert.equal(list.status, 200);
        const adminDto = (await list.json() as any).items[0];
        assert.equal(adminDto.id, account.id);
        assert.equal(adminDto.tokenVersion, account.tokenVersion);
        assert.equal(adminDto.permissions, null);
        assert.equal(adminDto.passwordHash, undefined);
        const create = { username: 'worker', password: 'First-Password-2026!', permissions: ['services:view'] };
        assert.equal((await accountPost(users, create, 'https://foreign.example')).status, 403);
        assert.equal((await post(users, create, newCookie)).status, 403);
        assert.equal((await accountPost(users, { ...create, permissions: ['services:edit'] })).status, 400);
        assert.equal((await accountPost(users, { ...create, permissions: ['services:view', 'services:view'] })).status, 400);
        assert.equal((await accountPost(users, { ...create, role: 'admin' })).status, 400);
        const createdResponse = await accountPost(users, create);
        assert.equal(createdResponse.status, 201);
        const operatorDto = (await createdResponse.json() as any).item;
        assert.equal(operatorDto.role, 'operator');
        assert.equal(operatorDto.mustChangePassword, true);
        assert.equal(operatorDto.passwordHash, undefined);
        assert.equal(await verifyPassword(create.password, created.passwordHash), true);
        const change = { expectedVersion: 1, permissions: ['services:view', 'services:edit'], isActive: false };
        assert.equal((await accountPost(users + '/42', { ...change, expectedVersion: account.tokenVersion })).status, 403);
        assert.equal((await accountPost(users + '/42/reset-password', { expectedVersion: account.tokenVersion, password: create.password })).status, 403);
        const edited = await accountPost(users + '/43', change);
        assert.equal(edited.status, 200);
        assert.equal((await edited.json() as any).item.tokenVersion, 2);
        assert.equal(created.isActive, false);
        assert.equal((await accountPost(users + '/43', change)).status, 409);
        const reset = await accountPost(users + '/43/reset-password', { expectedVersion: 2, password: 'Reset-Password-2026!' });
        assert.equal(reset.status, 200);
        const resetDto = (await reset.json() as any).item;
        assert.equal(resetDto.tokenVersion, 3);
        assert.equal(resetDto.mustChangePassword, true);
        assert.equal(resetDto.passwordHash, undefined);
        assert.equal(await verifyPassword('Reset-Password-2026!', created.passwordHash), true);
        assert.equal((await fetch(base + users, { headers: { cookie: newCookie, origin: 'https://foreign.example' } })).status, 403);

        const history = users + '/43/permission-history';
        const adminGet = (path: string, headers: Record<string, string> = {}) =>
            fetch(base + path, { headers: { cookie: newCookie, ...headers } });
        const firstHistory = await adminGet(history);
        assert.equal(firstHistory.status, 200);
        assert.equal(firstHistory.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await firstHistory.json(), { items: [permissionEvent], nextBeforeId: 3 });
        assert.equal((await adminGet(history + '?limit=1&beforeId=4')).status, 200);
        assert.deepEqual(historyQueries, [[43, 25, undefined], [43, 1, 4]]);
        assert.deepEqual(writeActorIds, [account.id, account.id]);
        assert.equal((await fetch(base + history)).status, 401);
        assert.equal((await adminGet(history, { origin: 'https://foreign.example' })).status, 403);
        assert.equal((await adminGet(users + '/2147483648/permission-history')).status, 400);
        assert.equal((await adminGet(users + '/99/permission-history')).status, 404);
        for (const query of ['limit=0', 'limit=101', 'limit=1&limit=2', 'beforeId=0', 'beforeId=2147483648']) {
            assert.equal((await adminGet(history + '?' + query)).status, 400);
        }
        assert.equal(historyQueries.length, 2);

        const logged: unknown[] = [];
        const originalConsoleError = console.error;
        console.error = (...args) => logged.push(...args);
        try {
            historyError = new Error('fixture sensitive database diagnostic');
            assert.equal((await adminGet(history)).status, 503);
            assert.deepEqual(logged, ['Account management request failed']);
        } finally {
            historyError = undefined;
            console.error = originalConsoleError;
        }

        account.role = 'operator';
        account.mustChangePassword = true;
        const operatorLogin = await post('/api/auth/login', { username: account.username, password: 'Changed-Password-2026!' });
        assert.equal(operatorLogin.status, 200);
        const operatorSession = await operatorLogin.json() as any;
        assert.equal(operatorSession.role, 'operator');
        assert.deepEqual(operatorSession.permissions, ['services:view']);
        const operatorCookie = operatorLogin.headers.get('set-cookie')!.split(';')[0];
        const get = (path: string, cookie = operatorCookie) => fetch(base + path, { headers: { cookie } });
        assert.equal((await get('/protected')).status, 403);
        assert.equal(operatorSession.accountManagement, false);
        const forced = await get('/api/admin/v3/entities/service?test=1');
        assert.equal(forced.status, 403);
        assert.equal((await forced.json() as any).code, 'PASSWORD_CHANGE_REQUIRED');
        const operatorChanged = await post('/api/auth/change-password', {
            currentPassword: 'Changed-Password-2026!', newPassword: 'Operator-New-2026!'
        }, operatorCookie);
        assert.equal(operatorChanged.status, 200);
        const operatorChangedSession = await operatorChanged.json() as any;
        assert.equal(operatorChangedSession.role, 'operator');
        assert.equal(operatorChangedSession.accountManagement, false);
        const scopedCookie = operatorChanged.headers.get('set-cookie')!.split(';')[0];
        assert.equal((await get('/api/admin/v3/entities/service?test=1', scopedCookie)).status, 200);
        assert.equal((await get('/protected', scopedCookie)).status, 403);
        assert.equal((await get('/api/auth/users', scopedCookie)).status, 403);
        assert.equal((await get(history, scopedCookie)).status, 403);
        account.permissions = [];
        const bootstrap = await get('/api/init-data?test=1', scopedCookie);
        assert.equal(bootstrap.status, 200);
        const bootstrapData = await bootstrap.json() as any;
        assert.deepEqual(bootstrapData.categories, []);
        assert.deepEqual(bootstrapData.floors, []);
        assert.deepEqual(bootstrapData.locations, {});
        assert.deepEqual(bootstrapData.languages, ['vi']);
        assert.equal((await get('/api/admin/v3/entities/service', scopedCookie)).status, 403);

        const logout = await post('/api/auth/logout', {}, newCookie);
        assert.equal(logout.status, 200);
        assert.match(logout.headers.get('set-cookie')!, /Expires=Thu, 01 Jan 1970/i);
        // Even an enabled host cannot offer account management to a legacy credential.
        store.adminUserStoreAvailable = async () => false;
        process.env.ADMIN_USERNAME = 'legacy-admin';
        process.env.ADMIN_PASSWORD_HASH = createScryptPasswordHash('Legacy-Password-2026!');
        const legacyLogin = await post('/api/auth/login', { username: 'legacy-admin', password: 'Legacy-Password-2026!' });
        assert.equal(legacyLogin.status, 200);
        const legacySession = await legacyLogin.json() as any;
        assert.equal(legacySession.authMode, 'legacy');
        assert.equal(legacySession.accountManagement, false);
        const legacyCookie = legacyLogin.headers.get('set-cookie')!.split(';')[0];
        const legacyMe = await fetch(base + '/api/auth/me', { headers: { cookie: legacyCookie } });
        assert.equal((await legacyMe.json() as any).accountManagement, false);
        assert.equal((await fetch(base + users, { headers: { cookie: legacyCookie } })).status, 403);
        assert.equal((await get(history, legacyCookie)).status, 403);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        Object.assign(store, originals);
        for (const [key, value] of Object.entries(oldEnv)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
}

run(false).then(() => run(true)).then(() => console.log('auth HTTP route tests passed')).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
