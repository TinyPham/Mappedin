import assert from 'node:assert/strict';
import express from 'express';
import { createScryptPasswordHash, registerAuthRoutes, requireAdmin, verifyPassword } from './index';

// Substitute only persistence; exercise real HTTP routes, password hashing and JWT cookies.
const store = require('./adminUserRepository');
async function run() {
    const account = {
        id: 42, username: 'portal-test', role: 'admin', isActive: true,
        passwordHash: createScryptPasswordHash('Initial-Password-2026!'),
        tokenVersion: 1, mustChangePassword: false, failedLoginAttempts: 0, lockoutEnd: null
    };
    const replacements = {
        adminUserStoreAvailable: async () => true,
        ensureLegacyAdminBootstrap: async () => false,
        getAdminUserByUsername: async (username: string) => username === account.username ? { ...account } : null,
        getAdminUserById: async (id: number) => id === account.id ? { ...account } : null,
        recordAdminLoginSuccess: async () => ({ ...account }),
        recordAdminLoginFailure: async () => ({ ...account }),
        changeAdminPassword: async (_id: number, passwordHash: string) => {
            account.passwordHash = passwordHash;
            account.tokenVersion++;
            return { ...account };
        }
    };
    const originals = Object.fromEntries(Object.keys(replacements).map(key => [key, store[key]]));
    Object.assign(store, replacements);
    const oldEnv = { NODE_ENV: process.env.NODE_ENV, JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET };
    process.env.NODE_ENV = 'development';
    process.env.JWT_ACCESS_SECRET = 'isolated-http-test-secret-with-32-characters';
    const app = express();
    app.use(express.json());
    registerAuthRoutes(app);
    app.get('/protected', requireAdmin, (_req, res) => res.json({ ok: true }));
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
        assert.equal(session.username, account.username);
        assert.equal(session.passwordHash, undefined);
        const cookieHeader = login.headers.get('set-cookie')!;
        assert.match(cookieHeader, /HttpOnly/i);
        const oldCookie = cookieHeader.split(';')[0];
        assert.equal((await fetch(base + '/protected', { headers: { cookie: oldCookie } })).status, 200);
        const changed = await post('/api/auth/change-password', {
            currentPassword: 'Initial-Password-2026!', newPassword: 'Changed-Password-2026!'
        }, oldCookie);
        assert.equal(changed.status, 200);
        assert.equal(await verifyPassword('Changed-Password-2026!', account.passwordHash), true);
        assert.equal(account.tokenVersion, 2);
        assert.equal((await fetch(base + '/api/auth/me', { headers: { cookie: oldCookie } })).status, 401);
        const newCookie = changed.headers.get('set-cookie')!.split(';')[0];
        assert.equal((await fetch(base + '/protected', { headers: { cookie: newCookie } })).status, 200);
        assert.equal((await post('/api/auth/login', { username: account.username, password: 'Initial-Password-2026!' })).status, 401);
        const logout = await post('/api/auth/logout', {}, newCookie);
        assert.equal(logout.status, 200);
        assert.match(logout.headers.get('set-cookie')!, /Expires=Thu, 01 Jan 1970/i);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        Object.assign(store, originals);
        for (const [key, value] of Object.entries(oldEnv)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
}

run().then(() => console.log('auth HTTP route tests passed')).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
