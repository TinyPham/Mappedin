import type { Application, Request, RequestHandler } from 'express';
import type sql from 'mssql';
import type { AdminUserRecord } from '../auth/adminUserRepository';
import { PortalWritePermissionError, portalWriteAuthorizer } from '../auth/portalPermissions';
import { PlaceContentError } from '../places/placeContentModel';
import { requirePlaceContentSameOrigin, verifiedPlaceContentActor } from '../places/placeContentRoutes';
import { exactKeys, ReleaseError, uuid } from '../releases/manifest';
import { stagingTransaction } from '../releases/manifestRepository';
import { validateTemplateApply, validateTemplatePreview } from './modelTemplates';
import { applyModelTemplate, assertModelTemplatesSchema, previewModelTemplate, readModelTemplateHistory, readModelTemplates } from './modelTemplatesRepository';

function requireWriteActor(req: Request) {
    requirePlaceContentSameOrigin(req);
    const actor = verifiedPlaceContentActor(req);
    const { adminAuthMode, adminAccount } = req as Request & { adminAuthMode?: string; adminAccount?: AdminUserRecord };
    if (adminAuthMode !== 'database' || !adminAccount) {
        throw new ReleaseError(403, 'WP12_TEMPLATE_DATABASE_ADMIN_REQUIRED', 'A database admin account is required to edit templates.');
    }
    if (adminAccount.mustChangePassword) {
        throw new ReleaseError(403, 'PASSWORD_CHANGE_REQUIRED', 'Change your password before editing templates.');
    }
    return actor;
}

export function registerModelTemplatesRoutes(app: Application, deps: {
    requireAdmin: RequestHandler;
    getDbConnection: () => Promise<sql.ConnectionPool | null>;
    sql: typeof import('mssql');
    enabled: () => boolean;
}) {
    const path = '/api/admin/model-templates';
    const handle = (step: 'registry' | 'history' | 'preview' | 'apply'): RequestHandler => async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            if (!deps.enabled()) throw new ReleaseError(503, 'WP12_TEMPLATES_DISABLED', 'Model templates are available on staging only.');
            exactKeys(req.query, []);
            const types = deps.sql;
            let work: (tx: sql.Transaction) => Promise<unknown>;
            switch (step) {
                case 'registry':
                    work = tx => readModelTemplates(tx, types);
                    break;
                case 'history': {
                    const templateId = uuid(req.params.templateId);
                    work = tx => readModelTemplateHistory(tx, types, templateId);
                    break;
                }
                case 'preview': {
                    requireWriteActor(req);
                    const input = validateTemplatePreview(req.body);
                    portalWriteAuthorizer(req, 'models')?.(input.expectedVersion === 0 ? 'create' : 'edit');
                    work = tx => previewModelTemplate(tx, types, input);
                    break;
                }
                case 'apply': {
                    const actor = requireWriteActor(req);
                    const input = validateTemplateApply(req.body);
                    portalWriteAuthorizer(req, 'models')?.(input.expectedVersion === 0 ? 'create' : 'edit');
                    work = tx => applyModelTemplate(tx, types, input, actor);
                    break;
                }
            }
            const pool = await deps.getDbConnection();
            if (!pool) throw new ReleaseError(503, 'DATABASE_UNAVAILABLE', 'Staging database unavailable.');
            res.json(await stagingTransaction(pool, types, true, async tx => {
                await assertModelTemplatesSchema(tx);
                return work(tx);
            }, step === 'apply'));
        } catch (error) {
            if (error instanceof ReleaseError || error instanceof PlaceContentError || error instanceof PortalWritePermissionError) {
                res.status(error.status).json({ code: error.code, error: error.message });
                return;
            }
            res.status(500).json({ code: 'WP12_TEMPLATES_FAILED', error: 'Unable to process the staging model template request.' });
        }
    };
    app.get(path, deps.requireAdmin, handle('registry'));
    app.get(path + '/:templateId', deps.requireAdmin, handle('history'));
    app.post(path + '/preview', deps.requireAdmin, handle('preview'));
    app.post(path + '/apply', deps.requireAdmin, handle('apply'));
}
