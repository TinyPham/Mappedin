import type { Application, RequestHandler } from 'express';
import type sql from 'mssql';
import { exactKeys, ReleaseError } from '../releases/manifest';
import { readModelCatalog } from './modelCatalogRepository';

export function registerModelCatalogRoutes(app: Application, deps: {
    requireAdmin: RequestHandler;
    getDbConnection: () => Promise<sql.ConnectionPool | null>;
    enabled: () => boolean;
}) {
    app.get('/api/admin/model-catalog', deps.requireAdmin, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            if (!deps.enabled()) throw new ReleaseError(503, 'WP12_DISABLED', 'Model catalog inventory is available on staging only.');
            exactKeys(req.query, []);
            const pool = await deps.getDbConnection();
            if (!pool) throw new ReleaseError(503, 'DATABASE_UNAVAILABLE', 'Staging database unavailable.');
            res.json(await readModelCatalog(pool));
        } catch (error) {
            if (error instanceof ReleaseError) {
                res.status(error.status).json({ code: error.code, error: error.message });
                return;
            }
            res.status(500).json({ code: 'WP12_FAILED', error: 'Unable to read the staging model catalog.' });
        }
    });
}
