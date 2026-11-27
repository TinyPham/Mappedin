import type { Application, RequestHandler } from 'express';
import type sql from 'mssql';
import { listPlaceInventory } from './placeInventory';
import { PlaceReadError } from './placeRepository';

export function registerPlaceInventoryRoutes(app: Application, dependencies: {
    requireAdmin: RequestHandler;
    getDbConnection: () => Promise<sql.ConnectionPool | null>;
    sql: typeof import('mssql');
}) {
    app.get('/api/admin/places', dependencies.requireAdmin, async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        try {
            const db = await dependencies.getDbConnection();
            if (!db) return res.status(503).json({error: 'Database connection currently unavailable'});
            res.json(await listPlaceInventory(db, dependencies.sql, req.query));
        } catch (error) {
            if (error instanceof PlaceReadError) {
                return res.status(error.status).json({code: error.code, error: error.message});
            }
            return res.status(500).json({error: 'Unable to load Place inventory'});
        }
    });
}
