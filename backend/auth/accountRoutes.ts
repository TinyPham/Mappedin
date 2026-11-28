import type { Request, RequestHandler, Response } from 'express';
import {
    createOperator, getAdminUserById, listAdminUserPermissionHistory, listAdminUsers,
    MAX_PERMISSION_HISTORY_LIMIT, resetOperatorPassword, updateOperator, type AdminUserRecord
} from './adminUserRepository';
import { validatePermissions } from './portalPermissions';

type Dependencies = {
    requireAdmin: RequestHandler;
    validateNewAdminPassword: (password: unknown, username: string) => string | null;
    createScryptPasswordHash: (password: string) => string;
};

function accountDto(account: AdminUserRecord) {
    return {
        id: account.id,
        username: account.username,
        role: account.role,
        ...(account.placeRestricted ? { placeRestricted: true } : {}),
        permissions: account.role === 'admin' ? null : account.permissions ?? [],
        isActive: account.isActive,
        tokenVersion: account.tokenVersion,
        mustChangePassword: account.mustChangePassword,
        lastLoginAt: account.lastLoginAt,
        passwordChangedAt: account.passwordChangedAt,
        createdAt: account.createdAt,
        updatedAt: account.updatedAt
    };
}

function sameOrigin(req: Request): boolean {
    const site = req.get('sec-fetch-site');
    if (site && site !== 'same-origin' && site !== 'none') return false;
    const origin = req.get('origin');
    // Ordinary same-origin browser GETs do not include an Origin header.
    if (!origin) return req.method === 'GET';
    return origin === `${req.protocol}://${req.get('host')}`;
}

function positiveInt(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function positiveIntParameter(value: unknown): number | null {
    if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) return null;
    const parsed = Number(value);
    return positiveInt(parsed) ? parsed : null;
}

function exactBody(body: unknown, fields: string[]): body is Record<string, any> {
    return !!body && typeof body === 'object' && !Array.isArray(body)
        && Object.keys(body).length === fields.length
        && fields.every(field => Object.prototype.hasOwnProperty.call(body, field));
}

function parsePermissions(input: unknown): string[] {
    const permissions = validatePermissions(input);
    if (JSON.stringify(permissions).length > 4000) throw new Error('Permissions exceed storage capacity');
    return permissions;
}

export function registerAccountRoutes(app: { get: Function; post: Function }, deps: Dependencies) {
    const base = '/api/auth/users';
    const guard = (handler: (req: Request, res: Response, actor: AdminUserRecord) => Promise<unknown>): RequestHandler =>
        async (req, res) => {
            res.setHeader('Cache-Control', 'no-store');
            const { adminAccount, adminAuthMode } = req as Request & {
                adminAccount?: AdminUserRecord; adminAuthMode?: string;
            };
            if (adminAuthMode !== 'database' || adminAccount?.role !== 'admin' || !adminAccount.isActive) {
                res.status(403).json({ error: 'Database administrator required' });
                return;
            }
            if (!sameOrigin(req)) {
                res.status(403).json({ code: 'SAME_ORIGIN_REQUIRED', error: 'Same-origin request required' });
                return;
            }
            try {
                await handler(req, res, adminAccount);
            } catch (error: any) {
                const number = error?.number ?? error?.originalError?.info?.number;
                if (number === 2601 || number === 2627) {
                    res.status(409).json({ error: 'Username already exists' });
                    return;
                }
                console.error('Account management request failed');
                res.status(503).json({ error: 'Account management service unavailable' });
            }
        };

    app.get(base, deps.requireAdmin, guard(async (_req, res) => {
        return res.json({ items: (await listAdminUsers()).map(accountDto) });
    }));

    app.get(base + '/:id/permission-history', deps.requireAdmin, guard(async (req, res) => {
        const id = positiveIntParameter(req.params.id);
        const limit = req.query.limit === undefined ? 25 : positiveIntParameter(req.query.limit);
        const beforeId = req.query.beforeId === undefined ? undefined : positiveIntParameter(req.query.beforeId);
        if (id === null || limit === null || limit > MAX_PERMISSION_HISTORY_LIMIT || beforeId === null) {
            return res.status(400).json({ error: 'Invalid id or permission history pagination' });
        }
        const account = await getAdminUserById(id);
        if (!account) return res.status(404).json({ error: 'Account not found' });
        return res.json(await listAdminUserPermissionHistory(id, limit, beforeId));
    }));

    app.post(base, deps.requireAdmin, guard(async (req, res, actor) => {
        const scoped = exactBody(req.body, ['username', 'password', 'permissions', 'placeRestricted'])
            && req.body.placeRestricted === true;
        if (!scoped && !exactBody(req.body, ['username', 'password', 'permissions'])) {
            return res.status(400).json({ error: 'Username, password and permissions are required' });
        }
        const { username: raw, password } = req.body;
        const username = typeof raw === 'string' ? raw.trim() : '';
        if (!username || username.length > 100 || /[\x00-\x1f\x7f]/.test(username)) {
            return res.status(400).json({ error: 'Invalid username' });
        }
        const passwordError = deps.validateNewAdminPassword(password, username);
        if (passwordError) return res.status(400).json({ error: passwordError });
        let permissions: string[];
        try {
            permissions = parsePermissions(req.body.permissions);
        } catch {
            return res.status(400).json({ error: 'Invalid permissions' });
        }
        if (scoped && permissions.length) return res.status(400).json({ error: 'Cấp quyền cửa hàng trong mục phạm vi quản lý.' });
        const account = await createOperator(username, deps.createScryptPasswordHash(password), permissions, actor.id, scoped);
        if (!account) throw new Error('Operator creation returned no record');
        return res.status(201).json({ item: accountDto(account) });
    }));

    async function editableOperator(req: Request, res: Response): Promise<AdminUserRecord | null> {
        const id = positiveIntParameter(req.params.id);
        if (id === null || !positiveInt(req.body.expectedVersion)) {
            res.status(400).json({ error: 'Invalid id or expectedVersion' });
            return null;
        }
        const account = await getAdminUserById(id);
        if (!account) {
            res.status(404).json({ error: 'Account not found' });
            return null;
        }
        if (account.role !== 'operator') {
            res.status(403).json({ error: 'Only operator accounts can be modified' });
            return null;
        }
        if (account.tokenVersion !== req.body.expectedVersion) {
            res.status(409).json({ error: 'Account changed; reload and retry' });
            return null;
        }
        return account;
    }

    app.post(base + '/:id', deps.requireAdmin, guard(async (req, res, actor) => {
        if (!exactBody(req.body, ['expectedVersion', 'permissions', 'isActive']) || typeof req.body.isActive !== 'boolean') {
            return res.status(400).json({ error: 'Invalid account update' });
        }
        let permissions: string[];
        try {
            permissions = parsePermissions(req.body.permissions);
        } catch {
            return res.status(400).json({ error: 'Invalid permissions' });
        }
        const account = await editableOperator(req, res);
        if (!account) return;
        const updated = await updateOperator(account.id, req.body.expectedVersion, permissions, req.body.isActive, actor.id);
        if (!updated) return res.status(409).json({ error: 'Account changed; reload and retry' });
        return res.json({ item: accountDto(updated) });
    }));

    app.post(base + '/:id/reset-password', deps.requireAdmin, guard(async (req, res) => {
        if (!exactBody(req.body, ['expectedVersion', 'password'])) {
            return res.status(400).json({ error: 'Invalid password reset' });
        }
        const account = await editableOperator(req, res);
        if (!account) return;
        const passwordError = deps.validateNewAdminPassword(req.body.password, account.username);
        if (passwordError) return res.status(400).json({ error: passwordError });
        const updated = await resetOperatorPassword(account.id, req.body.expectedVersion,
            deps.createScryptPasswordHash(req.body.password));
        if (!updated) return res.status(409).json({ error: 'Account changed; reload and retry' });
        return res.json({ item: accountDto(updated) });
    }));
}
