import type { Application, Request, RequestHandler } from 'express';
import { PlaceContentError } from '../places/placeContentModel';
import { requirePlaceContentSameOrigin, verifiedPlaceContentActor } from '../places/placeContentRoutes';
import { ReleaseError } from '../releases/manifest';
import { buildProviderProbePreview, ProviderProfileError } from './providerProfile';

type AdminRequest = Request & {
    adminAuthMode?: string;
    adminAccount?: { mustChangePassword?: boolean };
};

function requireProviderPlanner(req: Request) {
    requirePlaceContentSameOrigin(req);
    verifiedPlaceContentActor(req);
    const { adminAuthMode, adminAccount } = req as AdminRequest;
    if (adminAuthMode !== 'database' || !adminAccount) {
        throw new ReleaseError(403, 'WP14_DATABASE_ADMIN_REQUIRED',
            'A database admin account is required to plan staging provider probes.');
    }
    if (adminAccount.mustChangePassword) {
        throw new ReleaseError(403, 'PASSWORD_CHANGE_REQUIRED',
            'Change your password before planning staging provider probes.');
    }
}

/** WP14 planning/fixture preview. Has no database, HTTP client, or secret resolver dependency. */
export function registerProviderProbePlanRoutes(app: Application, deps: {
    requireAdmin: RequestHandler;
    enabled: () => boolean;
}) {
    const noStore: RequestHandler = (_req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        next();
    };
    app.post('/api/admin/providers/probe-plan', noStore, deps.requireAdmin, (async (req, res) => {
        try {
            if (!deps.enabled()) {
                throw new ReleaseError(503, 'WP14_DISABLED', 'WP14 staging provider planning is disabled.');
            }
            // Inspect the raw URL so Express parsing cannot drop unknown keys.
            if (req.originalUrl.includes('?')) {
                throw new ReleaseError(400, 'INVALID_INPUT', 'Query parameters are unsupported.');
            }
            requireProviderPlanner(req);
            return void res.json(buildProviderProbePreview(req.body));
        } catch (error) {
            if (error instanceof ProviderProfileError || error instanceof ReleaseError ||
                error instanceof PlaceContentError) {
                return void res.status(error.status).json({ code: error.code, error: error.message });
            }
            return void res.status(500).json({
                code: 'WP14_FAILED', error: 'Unable to plan the staging provider probe.'
            });
        }
    }) as RequestHandler);
}
