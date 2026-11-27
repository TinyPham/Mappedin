import type { Application, Request, RequestHandler } from 'express';
import sql from 'mssql';
import type { AdminUserRecord } from '../auth/adminUserRepository';
import { assertStagingPublicationSchema, readPublishedRuntime } from '../modelCatalog/stagingPublicationRepository';
import { PlaceContentError } from '../places/placeContentModel';
import { requirePlaceContentSameOrigin, verifiedPlaceContentActor } from '../places/placeContentRoutes';
import { exactKeys, ReleaseError } from '../releases/manifest';
import { assertPortalReleaseDatabase, stagingTransaction } from '../releases/manifestRepository';
import { describeRuntimeConfig, previewRuntimeConfig, validateRuntimeConfigPreview } from './runtimeConfig';
import { previewPublishedRuntimeHierarchy, previewRuntimeConfigHierarchy, validatePublishedRuntimeContext,
    validateRuntimeConfigHierarchy } from './runtimeConfigHierarchy';
import { validateRuntimeConfigDraftApply, validateRuntimeConfigDraftProposal } from './runtimeConfigDraft';
import {
    applyRuntimeConfigDraft, previewRuntimeConfigDraft, readRuntimeConfigDraft, withRuntimeConfigDraft
} from './runtimeConfigDraftRepository';

type AdminRequest = Request & { adminAccount?: AdminUserRecord; adminAuthMode?: string };

function requireRuntimeConfigEditor(req: Request) {
    requirePlaceContentSameOrigin(req);
    const actor = verifiedPlaceContentActor(req);
    const { adminAccount, adminAuthMode } = req as AdminRequest;
    if (adminAuthMode !== 'database' || !adminAccount) {
        throw new ReleaseError(403, 'WP13_DATABASE_ADMIN_REQUIRED', 'A database admin account is required to preview runtime configuration.');
    }
    if (adminAccount.mustChangePassword) {
        throw new ReleaseError(403, 'PASSWORD_CHANGE_REQUIRED', 'Change your password before previewing runtime configuration.');
    }
    return actor;
}

export function registerRuntimeConfigRoutes(app: Application, deps: {
    requireAdmin: RequestHandler;
    getDbConnection: () => Promise<sql.ConnectionPool | null>;
    enabled: () => boolean;
}) {
    const path = '/api/admin/runtime-config';
    const noStore: RequestHandler = (_req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        next();
    };
    const handle = (operation: (req: Request) => (pool: sql.ConnectionPool) => Promise<unknown>): RequestHandler => async (req, res) => {
        try {
            if (!deps.enabled()) {
                throw new ReleaseError(503, 'WP13_DISABLED', 'Runtime configuration is available on staging only.');
            }
            // Inspect the raw query so keys discarded by the Express parser are rejected too.
            if (req.originalUrl.includes('?')) {
                throw new ReleaseError(400, 'INVALID_INPUT', 'Query parameters are unsupported.');
            }
            const work = operation(req);
            const pool = await deps.getDbConnection();
            if (!pool) throw new ReleaseError(503, 'DATABASE_UNAVAILABLE', 'Staging database unavailable.');
            res.json(await work(pool));
        } catch (error) {
            if (error instanceof ReleaseError || error instanceof PlaceContentError) {
                return void res.status(error.status).json({ code: error.code, error: error.message });
            }
            res.status(500).json({ code: 'WP13_FAILED', error: 'Unable to process the staging runtime configuration request.' });
        }
    };
    app.get(path, noStore, deps.requireAdmin, handle(() => async pool => {
        await assertPortalReleaseDatabase(pool);
        return describeRuntimeConfig();
    }));
    app.post(path + '/preview', noStore, deps.requireAdmin, handle(req => {
        requireRuntimeConfigEditor(req);
        const input = validateRuntimeConfigPreview(req.body);
        return async pool => {
            await assertPortalReleaseDatabase(pool);
            return previewRuntimeConfig(input);
        };
    }));
    app.post(path + '/hierarchy/preview', noStore, deps.requireAdmin, handle(req => {
        requireRuntimeConfigEditor(req);
        const input = validateRuntimeConfigHierarchy(req.body);
        return async pool => {
            await assertPortalReleaseDatabase(pool);
            return previewRuntimeConfigHierarchy(input);
        };
    }));
    app.post(path + '/hierarchy/published-preview', noStore, deps.requireAdmin, handle(req => {
        requireRuntimeConfigEditor(req);
        exactKeys(req.body, ['publicationRevision', 'manifestSha256', 'context']);
        const { publicationRevision, manifestSha256 } = req.body;
        if (!Number.isSafeInteger(publicationRevision) || publicationRevision < 1 || publicationRevision > 1000000 ||
            typeof manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifestSha256)) {
            throw new ReleaseError(400, 'PUBLICATION_INVALID', 'An exact staging publication revision and SHA-256 are required.');
        }
        const context = validatePublishedRuntimeContext(req.body.context);
        return pool => stagingTransaction(pool, sql, true, async tx => {
            await assertStagingPublicationSchema(tx);
            const published = await readPublishedRuntime(tx, sql, publicationRevision);
            if (published.manifestSha256 !== manifestSha256) {
                throw new ReleaseError(409, 'RUNTIME_PUBLICATION_MISMATCH', 'The staging publication SHA-256 did not match.');
            }
            return { ...previewPublishedRuntimeHierarchy(published.data, context),
                mode: 'staging-published-runtime-hierarchy', context, publicationRevision, manifestSha256,
                runtimeDraftRevision: published.runtimeDraftRevision, dataSha256: published.dataSha256 };
        }, false);
    }));
    app.get(path + '/draft', noStore, deps.requireAdmin, handle(() =>
        pool => withRuntimeConfigDraft(pool, false, readRuntimeConfigDraft)));
    app.post(path + '/draft/preview', noStore, deps.requireAdmin, handle(req => {
        requireRuntimeConfigEditor(req);
        const proposal = validateRuntimeConfigDraftProposal(req.body);
        return pool => withRuntimeConfigDraft(pool, false, tx => previewRuntimeConfigDraft(tx, proposal));
    }));
    app.post(path + '/draft/apply', noStore, deps.requireAdmin, handle(req => {
        const actor = requireRuntimeConfigEditor(req);
        const input = validateRuntimeConfigDraftApply(req.body);
        return pool => withRuntimeConfigDraft(pool, true, tx => applyRuntimeConfigDraft(tx, input, actor));
    }));
}
