import type { Express } from 'express';
import { getFlightNavigationTargets, getFlights } from './flightRepository';
import { getFlightPath } from './flightPathProvider';
import { getPublishedFlightPath } from './publishedFlightPath';
import { flightPathConfig } from '../config/flightPathConfig';

export function registerMapFlightRoutes(app: Express) {
    app.get('/api/flights', async (req, res) => {
        const startedAt = Date.now();

        try {
            const date = typeof req.query.date === 'string' ? req.query.date : null;
            const arrDep = typeof req.query.arrDep === 'string' ? req.query.arrDep.trim().toUpperCase() : null;
            const search = typeof req.query.search === 'string' ? req.query.search : null;

            if (arrDep && arrDep !== 'A' && arrDep !== 'D') {
                return res.status(400).json({ error: 'arrDep must be A or D' });
            }

            const flights = await getFlights({
                date,
                arrDep,
                search
            });

            console.info('[FlightData] List request completed:', {
                durationMs: Date.now() - startedAt,
                flightCount: flights.length,
                date,
                arrDep
            });
            res.json(flights);
        } catch (err: any) {
            console.error('[FlightData] List request failed:', {
                durationMs: Date.now() - startedAt,
                error: err
            });
            res.status(503).json({
                code: 'FLIGHT_DATA_UNAVAILABLE',
                error: 'Flight data is currently unavailable'
            });
        }
    });

    app.get('/api/flights/:id/path', async (req,res) => {
        res.setHeader('Cache-Control','no-store');
        const flightId=Number(req.params.id);
        if(!Number.isSafeInteger(flightId)||flightId<=0)return res.status(400).json({error:'Invalid flight id'});
        try {
            const {flight}=await getFlightNavigationTargets(flightId);
            if(!flight)return res.status(404).json({error:'Flight not found'});
            if(!flight.FlightNo||!flight.FlightDate)return res.json({flightId,path:{source:flightPathConfig.mode==='auto'?'flightradar24':flightPathConfig.mode,
                geometryKind:flightPathConfig.mode==='published-network'?'published-reference':'observed-track',
                status:'unavailable',segments:[],reason:'FLIGHT_IDENTITY_INCOMPLETE',provenance:{}}});
            // Source selection, credentials and limits live in flightPathConfig.ts.
            // The browser cannot override provider mode or receive the API token.
            const path=await getFlightPath({...flight,FlightNo:flight.FlightNo,FlightDate:flight.FlightDate},
                {publishedProvider:getPublishedFlightPath});
            return res.json({flightId,path});
        } catch {
            return res.status(503).json({code:'FLIGHT_PATH_UNAVAILABLE',error:'Flight path data is currently unavailable'});
        }
    });

    app.get('/api/flights/:id/navigation-targets', async (req, res) => {
        try {
            const flightId = Number(req.params.id);
            if (!Number.isInteger(flightId) || flightId <= 0) {
                return res.status(400).json({ error: 'Invalid flight id' });
            }

            const payload = await getFlightNavigationTargets(flightId);
            if (!payload.flight) {
                return res.status(404).json({ error: 'Flight not found' });
            }

            res.json({
                flight: payload.flight,
                counters: payload.counters
            });
        } catch (err: any) {
            console.error('Flight navigation target error:', err);
            res.status(500).json({ error: err.message || 'Failed to fetch flight navigation targets' });
        }
    });
}
