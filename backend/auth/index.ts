import {mapAppSettings} from '../config/mapAppSettings';
import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import {
    adminUserStoreAvailable,
    changeAdminPassword,
    ensureLegacyAdminBootstrap,
    getAdminUserById,
    getAdminUserByUsername,
    recordAdminLoginFailure,
    recordAdminLoginSuccess,
    type AdminUserRecord
} from './adminUserRepository';
import { registerAccountRoutes } from './accountRoutes';
import { canAccessStoreWorkspace } from '../portalV3/storeCampaignPolicy';
import { validatePermissions } from './portalPermissions';

export type AdminJwtPayload = {
    sub: string;
    role: 'admin';
    uid?: number;
    ver?: number;
    iat: number;
    exp: number;
};

export type AdminCookieOptions = {
    httpOnly: true;
    secure: boolean;
    sameSite: 'strict' | 'lax';
    path: '/';
    maxAge: number;
};

type ResolvedAdminSession = {
    payload: AdminJwtPayload;
    account: AdminUserRecord | null;
    authMode: 'database' | 'legacy';
};

const AUTH_COOKIE_NAME = 'admin_access_token';
const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOGIN_LOCKOUT_MINUTES = 15;
const MIN_ADMIN_PASSWORD_LENGTH = 12;
const MAX_ADMIN_PASSWORD_LENGTH = 128;

function base64UrlEncode(value: Buffer | string): string {
    return Buffer.from(value)
        .toString('base64')
        .replace(/=/g, '')
        .replace(/\+/g, '-')
        .replace(/\//g, '_');
}

function base64UrlDecode(value: string): Buffer {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(value.length / 4) * 4, '=');
    return Buffer.from(padded, 'base64');
}

function safeEqual(left: string, right: string): boolean {
    const leftBuffer = Buffer.from(left);
    const rightBuffer = Buffer.from(right);
    if (leftBuffer.length !== rightBuffer.length) return false;
    return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

export function createScryptPasswordHash(password: string, salt = crypto.randomBytes(16).toString('base64url')): string {
    const hash = crypto.scryptSync(password, salt, SCRYPT_KEY_LENGTH, {
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        maxmem: 32 * 1024 * 1024
    });

    return [
        'scrypt',
        String(SCRYPT_N),
        String(SCRYPT_R),
        String(SCRYPT_P),
        base64UrlEncode(salt),
        base64UrlEncode(hash)
    ].join('$');
}

export async function verifyPassword(password: string, storedHash: string | undefined | null): Promise<boolean> {
    if (!password || !storedHash) return false;

    const [algorithm, nRaw, rRaw, pRaw, saltRaw, expectedRaw] = storedHash.split('$');
    if (algorithm !== 'scrypt' || !nRaw || !rRaw || !pRaw || !saltRaw || !expectedRaw) return false;

    const n = Number(nRaw);
    const r = Number(rRaw);
    const p = Number(pRaw);
    if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;

    const salt = base64UrlDecode(saltRaw).toString();
    const actual = crypto.scryptSync(password, salt, SCRYPT_KEY_LENGTH, {
        N: n,
        r,
        p,
        maxmem: 32 * 1024 * 1024
    });

    return safeEqual(base64UrlEncode(actual), expectedRaw);
}

export function validateNewAdminPassword(password: unknown, username = ''): string | null {
    if (typeof password !== 'string') return 'Password is required';
    if (password.length < MIN_ADMIN_PASSWORD_LENGTH) {
        return `Password must contain at least ${MIN_ADMIN_PASSWORD_LENGTH} characters`;
    }
    if (password.length > MAX_ADMIN_PASSWORD_LENGTH) {
        return `Password must contain at most ${MAX_ADMIN_PASSWORD_LENGTH} characters`;
    }
    const normalizedUsername = username.trim().toLocaleLowerCase();
    if (normalizedUsername.length >= 3 && password.toLocaleLowerCase().includes(normalizedUsername)) {
        return 'Password must not contain the username';
    }
    return null;
}

function signJwtPart(unsignedToken: string, secret: string): string {
    return base64UrlEncode(crypto.createHmac('sha256', secret).update(unsignedToken).digest());
}

export function createAdminJwt(options: {
    username: string;
    secret: string;
    userId?: number;
    tokenVersion?: number;
    expiresInSeconds?: number;
    nowSeconds?: number;
}): string {
    const nowSeconds = options.nowSeconds ?? Math.floor(Date.now() / 1000);
    const expiresInSeconds = options.expiresInSeconds ?? ACCESS_TOKEN_TTL_SECONDS;
    const header = { alg: 'HS256', typ: 'JWT' };
    const payload: AdminJwtPayload = {
        sub: options.username,
        role: 'admin',
        ...(options.userId === undefined ? {} : { uid: options.userId }),
        ...(options.tokenVersion === undefined ? {} : { ver: options.tokenVersion }),
        iat: nowSeconds,
        exp: nowSeconds + expiresInSeconds
    };

    const unsignedToken = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
    return `${unsignedToken}.${signJwtPart(unsignedToken, options.secret)}`;
}

export function verifyAdminJwt(token: string | undefined | null, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): AdminJwtPayload | null {
    if (!token || !secret) return null;

    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [headerRaw, payloadRaw, signature] = parts;
    const unsignedToken = `${headerRaw}.${payloadRaw}`;
    const expectedSignature = signJwtPart(unsignedToken, secret);
    if (!safeEqual(signature, expectedSignature)) return null;

    try {
        const header = JSON.parse(base64UrlDecode(headerRaw).toString('utf8'));
        if (header.alg !== 'HS256' || header.typ !== 'JWT') return null;

        const payload = JSON.parse(base64UrlDecode(payloadRaw).toString('utf8')) as AdminJwtPayload;
        if (payload.role !== 'admin' || !payload.sub || !payload.exp || nowSeconds >= payload.exp) return null;
        if (payload.uid !== undefined && (!Number.isInteger(payload.uid) || payload.uid <= 0)) return null;
        if (payload.ver !== undefined && (!Number.isInteger(payload.ver) || payload.ver <= 0)) return null;
        if ((payload.uid === undefined) !== (payload.ver === undefined)) return null;
        return payload;
    } catch {
        return null;
    }
}

export function isAdminJwtCurrentForAccount(
    payload: AdminJwtPayload | null,
    account: Pick<AdminUserRecord, 'id' | 'username' | 'role' | 'isActive' | 'tokenVersion'> | null
): boolean {
    if (!payload || !account || !account.isActive || (account.role !== 'admin' && account.role !== 'operator')) return false;
    return payload.uid === account.id
        && payload.ver === account.tokenVersion
        && payload.sub === account.username
        && payload.role === 'admin';
}

export function buildAdminCookieOptions(nodeEnv = process.env.NODE_ENV || 'development'): AdminCookieOptions {
    const isProduction = nodeEnv === 'production';
    return {
        httpOnly: true,
        secure: isProduction,
        sameSite: isProduction ? 'strict' : 'lax',
        path: '/',
        maxAge: ACCESS_TOKEN_TTL_SECONDS * 1000
    };
}

function getCookieValue(req: Request, name: string): string | null {
    const cookieHeader = req.headers.cookie;
    if (!cookieHeader) return null;

    for (const part of cookieHeader.split(';')) {
        const [rawName, ...rawValue] = part.trim().split('=');
        if (rawName === name) {
            return decodeURIComponent(rawValue.join('='));
        }
    }

    return null;
}

export function getAdminAuthConfig() {
    const nodeEnv = process.env.NODE_ENV || 'development';
    const username = mapAppSettings.auth?.adminUsername ?? (process.env.ADMIN_USERNAME || (nodeEnv === 'production' ? '' : 'admin'));
    const passwordHash = process.env.ADMIN_PASSWORD_HASH || '';
    const jwtSecret = process.env.JWT_ACCESS_SECRET || '';

    if (nodeEnv === 'production') {
        if (!jwtSecret) throw new Error('Missing required admin auth environment variable: JWT_ACCESS_SECRET');
        if (jwtSecret.length < 32) throw new Error('JWT_ACCESS_SECRET must contain at least 32 characters in production');
    }

    return {
        nodeEnv,
        username,
        passwordHash,
        jwtSecret,
        cookieName: AUTH_COOKIE_NAME
    };
}

async function resolveAdminSession(req: Request): Promise<ResolvedAdminSession | null> {
    const config = getAdminAuthConfig();
    if (!config.jwtSecret) return null;
    const token = getCookieValue(req, config.cookieName);
    const payload = verifyAdminJwt(token, config.jwtSecret);
    if (!payload) return null;

    if (payload.uid !== undefined && payload.ver !== undefined) {
        const account = await getAdminUserById(payload.uid);
        if (!isAdminJwtCurrentForAccount(payload, account)) return null;
        return { payload, account, authMode: 'database' };
    }

    if (await adminUserStoreAvailable()) return null;
    return { payload, account: null, authMode: 'legacy' };
}

function sessionPermissions(account: AdminUserRecord | null): string[] | null {
    if (!account || account.role === 'admin') return null;
    if (account.placeRestricted) return [];
    try {
        return validatePermissions(account.permissions);
    } catch {
        return [];
    }
}

function canManageAccounts(enabled: boolean, account: AdminUserRecord | null): boolean {
    return enabled && account?.role === 'admin' && account.isActive && !account.mustChangePassword;
}

function publicSessionPayload(session: ResolvedAdminSession, accountRoutesEnabled: boolean) {
    return {
        authenticated: true,
        role: session.account?.role ?? 'admin',
        ...(session.account?.placeRestricted ? { placeRestricted: true } : {}),
        permissions: sessionPermissions(session.account),
        accountManagement: canManageAccounts(accountRoutesEnabled, session.account),
        username: session.payload.sub,
        mustChangePassword: Boolean(session.account?.mustChangePassword),
        authMode: session.authMode
    };
}

function setAdminCookie(res: Response, config: ReturnType<typeof getAdminAuthConfig>, token: string) {
    res.cookie(config.cookieName, token, buildAdminCookieOptions(config.nodeEnv));
}

let operatorAccess: ((method: string, path: string, permissions: string[]) => boolean) | undefined;

export function configureOperatorAccess(check: (method: string, path: string, permissions: string[]) => boolean) {
    operatorAccess = check;
}

export async function requireAdmin(req: Request, res: Response, next: NextFunction) {
    try {
        const session = await resolveAdminSession(req);
        if (!session) return res.status(401).json({ error: 'Admin authentication required' });
        const path = (req.originalUrl || (req.baseUrl + req.path)).split('?')[0];
        const passwordChange = req.method === 'POST' && path === '/api/auth/change-password';
        if (session.account?.mustChangePassword && !passwordChange) {
            return res.status(403).json({ code: 'PASSWORD_CHANGE_REQUIRED', error: 'Change your password before continuing' });
        }
        if (session.account?.role === 'operator' && !passwordChange) {
            const permissions = sessionPermissions(session.account);
            const allowed = session.account.placeRestricted ? canAccessStoreWorkspace(req.method, path)
                : permissions && !/^\/api\/auth\/users(?:\/|$)/i.test(path) && operatorAccess?.(req.method, path, permissions);
            if (!allowed) {
                return res.status(403).json({ error: 'Permission denied' });
            }
        }
        (req as any).admin = session.payload;
        (req as any).adminAccount = session.account;
        (req as any).adminAuthMode = session.authMode;
        return next();
    } catch (error) {
        console.error('Admin session validation error:', error);
        return res.status(503).json({ error: 'Admin authentication service unavailable' });
    }
}

async function loginWithDatabase(username: string, password: string) {
    const account = await getAdminUserByUsername(username);
    if (!account || !account.isActive || !['admin', 'operator'].includes(account.role)) return { status: 401 as const, account: null };

    const now = Date.now();
    const lockoutEndMs = account.lockoutEnd ? new Date(account.lockoutEnd).getTime() : 0;
    if (lockoutEndMs > now) {
        return { status: 429 as const, account, lockoutEnd: account.lockoutEnd };
    }

    const validPassword = await verifyPassword(password, account.passwordHash);
    if (!validPassword) {
        const updated = await recordAdminLoginFailure(account.id, MAX_FAILED_LOGIN_ATTEMPTS, LOGIN_LOCKOUT_MINUTES);
        const updatedLockoutMs = updated?.lockoutEnd ? new Date(updated.lockoutEnd).getTime() : 0;
        if (updatedLockoutMs > now) {
            return { status: 429 as const, account: updated, lockoutEnd: updated?.lockoutEnd ?? null };
        }
        return { status: 401 as const, account: updated };
    }

    const updated = await recordAdminLoginSuccess(account.id, account.tokenVersion);
    if (!updated || !updated.isActive || updated.tokenVersion !== account.tokenVersion) return { status: 401 as const, account: null };
    return { status: 200 as const, account: updated };
}

export function registerAuthRoutes(app: { post: Function; get: Function }) {
    const accountRoutesEnabled = Boolean(operatorAccess);
    app.post('/api/auth/login', async (req: Request, res: Response) => {
        try {
            const config = getAdminAuthConfig();
            if (!config.jwtSecret) {
                return res.status(503).json({ error: 'Admin login is not configured' });
            }
            const { username, password } = req.body || {};
            if (typeof username !== 'string' || typeof password !== 'string') {
                return res.status(401).json({ error: 'Invalid credentials' });
            }

            const databaseAuthAvailable = await adminUserStoreAvailable();
            if (databaseAuthAvailable) {
                await ensureLegacyAdminBootstrap(config.username, config.passwordHash);
                const login = await loginWithDatabase(username.trim(), password);
                if (login.status === 429) {
                    return res.status(429).json({
                        error: 'Too many failed login attempts',
                        lockedUntil: login.lockoutEnd ?? null
                    });
                }
                if (login.status !== 200 || !login.account) {
                    return res.status(401).json({ error: 'Invalid credentials' });
                }

                const token = createAdminJwt({
                    username: login.account.username,
                    userId: login.account.id,
                    tokenVersion: login.account.tokenVersion,
                    secret: config.jwtSecret
                });
                setAdminCookie(res, config, token);
                return res.json({
                    authenticated: true,
                    role: login.account.role,
                    ...(login.account.placeRestricted ? { placeRestricted: true } : {}),
                    permissions: sessionPermissions(login.account),
                    accountManagement: canManageAccounts(accountRoutesEnabled, login.account),
                    username: login.account.username,
                    mustChangePassword: login.account.mustChangePassword,
                    authMode: 'database'
                });
            }

            if (!config.passwordHash) {
                return res.status(503).json({ error: 'Admin login is not configured' });
            }

            const validUsername = username.trim() === config.username;
            const validPassword = await verifyPassword(password, config.passwordHash);
            if (!validUsername || !validPassword) {
                return res.status(401).json({ error: 'Invalid credentials' });
            }

            const token = createAdminJwt({ username: config.username, secret: config.jwtSecret });
            setAdminCookie(res, config, token);
            return res.json({
                authenticated: true,
                role: 'admin',
                permissions: null,
                accountManagement: false,
                username: config.username,
                mustChangePassword: false,
                authMode: 'legacy'
            });
        } catch (err: any) {
            console.error('Admin login error:', err.message || err);
            return res.status(503).json({ error: 'Login service unavailable' });
        }
    });

    app.post('/api/auth/logout', (_req: Request, res: Response) => {
        const config = getAdminAuthConfig();
        res.clearCookie(config.cookieName, {
            path: '/',
            sameSite: buildAdminCookieOptions(config.nodeEnv).sameSite,
            secure: buildAdminCookieOptions(config.nodeEnv).secure
        });
        return res.json({ authenticated: false });
    });

    app.get('/api/auth/me', async (req: Request, res: Response) => {
        try {
            const session = await resolveAdminSession(req);
            if (!session) return res.status(401).json({ authenticated: false });
            return res.json(publicSessionPayload(session, accountRoutesEnabled));
        } catch (error) {
            console.error('Admin session lookup error:', error);
            return res.status(503).json({ error: 'Admin authentication service unavailable' });
        }
    });

    app.post('/api/auth/change-password', requireAdmin, async (req: Request, res: Response) => {
        try {
            const sessionMode = (req as any).adminAuthMode;
            const account = (req as any).adminAccount as AdminUserRecord | null;
            if (sessionMode !== 'database' || !account) {
                return res.status(409).json({ error: 'Database-backed admin account is required to change password' });
            }

            const { currentPassword, newPassword } = req.body || {};
            if (typeof currentPassword !== 'string') {
                return res.status(400).json({ error: 'Current password is required' });
            }
            const passwordError = validateNewAdminPassword(newPassword, account.username);
            if (passwordError) return res.status(400).json({ error: passwordError });
            if (!await verifyPassword(currentPassword, account.passwordHash)) {
                return res.status(401).json({ error: 'Current password is incorrect' });
            }
            if (await verifyPassword(newPassword, account.passwordHash)) {
                return res.status(400).json({ error: 'New password must be different from the current password' });
            }

            const updated = await changeAdminPassword(account.id, createScryptPasswordHash(newPassword), account.tokenVersion);
            if (!updated) return res.status(409).json({ error: 'Account changed; sign in again' });

            const config = getAdminAuthConfig();
            const token = createAdminJwt({
                username: updated.username,
                userId: updated.id,
                tokenVersion: updated.tokenVersion,
                secret: config.jwtSecret
            });
            setAdminCookie(res, config, token);
            return res.json({
                changed: true,
                authenticated: true,
                username: updated.username,
                role: updated.role,
                ...(updated.placeRestricted ? { placeRestricted: true } : {}),
                permissions: sessionPermissions(updated),
                accountManagement: canManageAccounts(accountRoutesEnabled, updated),
                mustChangePassword: false,
                authMode: 'database'
            });
        } catch (error) {
            console.error('Admin password change error:', error);
            return res.status(503).json({ error: 'Password change service unavailable' });
        }
    });
    if (accountRoutesEnabled) registerAccountRoutes(app, { requireAdmin, validateNewAdminPassword, createScryptPasswordHash });
}
