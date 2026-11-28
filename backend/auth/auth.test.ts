import assert from 'node:assert/strict';
import {
    buildAdminCookieOptions,
    createAdminJwt,
    createScryptPasswordHash,
    isAdminJwtCurrentForAccount,
    validateNewAdminPassword,
    verifyAdminJwt,
    verifyPassword
} from './index';

async function run() {
    const passwordHash = createScryptPasswordHash('correct-password', 'fixed-test-salt');
    assert.equal(await verifyPassword('correct-password', passwordHash), true);
    assert.equal(await verifyPassword('wrong-password', passwordHash), false);

    const token = createAdminJwt({
        username: 'admin',
        userId: 42,
        tokenVersion: 7,
        secret: 'test-secret-with-enough-length',
        expiresInSeconds: 60,
        nowSeconds: 1_700_000_000
    });

    const payload = verifyAdminJwt(token, 'test-secret-with-enough-length', 1_700_000_010);
    assert.deepEqual(payload, {
        sub: 'admin',
        role: 'admin',
        uid: 42,
        ver: 7,
        iat: 1_700_000_000,
        exp: 1_700_000_060
    });

    assert.equal(verifyAdminJwt(`${token.slice(0, -1)}x`, 'test-secret-with-enough-length', 1_700_000_010), null);
    assert.equal(verifyAdminJwt(token, 'test-secret-with-enough-length', 1_700_000_061), null);

    assert.equal(isAdminJwtCurrentForAccount(payload, {
        id: 42,
        username: 'admin',
        role: 'admin',
        isActive: true,
        tokenVersion: 7
    }), true);
    assert.equal(isAdminJwtCurrentForAccount(payload, {
        id: 42,
        username: 'admin',
        role: 'admin',
        isActive: true,
        tokenVersion: 8
    }), false);
    assert.equal(isAdminJwtCurrentForAccount(payload, {
        id: 42,
        username: 'admin',
        role: 'admin',
        isActive: false,
        tokenVersion: 7
    }), false);

    assert.equal(isAdminJwtCurrentForAccount(payload, {
        id: 42, username: 'admin', role: 'operator', isActive: true, tokenVersion: 7
    }), true);

    assert.equal(validateNewAdminPassword('short', 'admin')?.length > 0, true);
    assert.equal(validateNewAdminPassword('admin-admin-admin', 'admin')?.length > 0, true);
    assert.equal(validateNewAdminPassword('LongThanh-Portal-2026!', 'admin'), null);

    assert.deepEqual(buildAdminCookieOptions('production'), {
        httpOnly: true,
        secure: true,
        sameSite: 'strict',
        path: '/',
        maxAge: 3600000
    });

    assert.deepEqual(buildAdminCookieOptions('development'), {
        httpOnly: true,
        secure: false,
        sameSite: 'lax',
        path: '/',
        maxAge: 3600000
    });
}

run()
    .then(() => console.log('auth tests passed'))
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
