import express, { type Application, type RequestHandler, type Response } from 'express';
import { PlaceContentError } from '../places/placeContentModel';
import { requirePlaceContentSameOrigin, verifiedPlaceContentActor } from '../places/placeContentRoutes';
import { ReleaseError } from '../releases/manifest';
import { previewFlightNormalization } from './flightNormalizationPreview';

function respondToPreviewError(res: Response, error: unknown): void {
    if (error instanceof PlaceContentError || error instanceof ReleaseError) {
        res.status(error.status).json({ code: error.code, error: error.message });
        return;
    }
    res.status(500).json({ code: 'WP15_FAILED', error: 'Unable to preview staging flight normalization.' });
}

/** Register before host body parsers so authentication and the fixture byte limit apply first. */
export function registerFlightNormalizationPreviewRoutes(app: Application, deps: {
    requireAdmin: RequestHandler;
    enabled: () => boolean;
}) {
    const noStore: RequestHandler = (_req, res, next) => {
        res.setHeader('Cache-Control', 'no-store');
        next();
    };
    const requirePreviewAccess: RequestHandler = (req, res, next) => {
        try {
            if (!deps.enabled()) {
                throw new ReleaseError(503, 'WP15_DISABLED', 'WP15 staging normalization preview is disabled.');
            }
            requirePlaceContentSameOrigin(req);
            verifiedPlaceContentActor(req);
            const { adminAuthMode, adminAccount } = req as typeof req & {
                adminAuthMode?: string;
                adminAccount?: { mustChangePassword?: boolean };
            };
            if (adminAuthMode !== 'database' || !adminAccount) {
                throw new ReleaseError(403, 'WP15_DATABASE_ADMIN_REQUIRED',
                    'A database admin account is required to preview staging flight normalization.');
            }
            if (adminAccount.mustChangePassword) {
                throw new ReleaseError(403, 'PASSWORD_CHANGE_REQUIRED',
                    'Change your password before previewing staging flight normalization.');
            }
            if (req.originalUrl.includes('?')) {
                throw new ReleaseError(400, 'INVALID_INPUT', 'Query parameters are unsupported.');
            }
            if (req.body !== undefined) {
                throw new Error('The preview route must read its own request body.');
            }
            if (!req.is('application/json')) {
                throw new ReleaseError(415, 'UNSUPPORTED_MEDIA_TYPE', 'An uncompressed application/json fixture is required.');
            }
        } catch (error) {
            return respondToPreviewError(res, error);
        }
        next();
    };

    const parseJson = express.json({ limit: '64kb', inflate: false });
    const readFixture: RequestHandler = (req, res, next) => {
        parseJson(req, res, error => {
            if (!error) return next();
            if (error.status === 413) {
                return void res.status(413).json({ code: 'FIXTURE_TOO_LARGE', error: 'Fixtures may not exceed 64 KiB.' });
            }
            if (error.status === 415) {
                return void res.status(415).json({ code: 'UNSUPPORTED_MEDIA_TYPE',
                    error: 'An uncompressed application/json fixture with a supported charset is required.' });
            }
            if (error.status === 400) {
                return void res.status(400).json({ code: 'INVALID_JSON', error: 'A valid JSON fixture is required.' });
            }
            respondToPreviewError(res, error);
        });
    };

    app.post('/api/admin/flight-normalization/preview', noStore, deps.requireAdmin, requirePreviewAccess, readFixture,
        (req, res) => {
            try {
                res.json(previewFlightNormalization(req.body));
            } catch (error) {
                respondToPreviewError(res, error);
            }
        });
}
