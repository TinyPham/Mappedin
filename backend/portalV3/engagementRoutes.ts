import type {Application, Request, RequestHandler, Response} from 'express';
import {PlaceContentError} from '../places/placeContentModel';
import {requirePlaceContentSameOrigin, verifiedPlaceContentActor} from '../places/placeContentRoutes';
import {ReleaseError} from '../releases/manifest';
import {engagementCatalog, type createEngagementService} from './engagementFixtures';
import {GovernanceError} from './governance';
import {PortalError, invalid, object} from './model';

export const engagementAdminPath = '/api/admin/v3/engagement-fixtures';
const subjects = `${engagementAdminPath}/:partnerId/:programId/subjects`;
const subject = `${subjects}/:subjectId`;

export function registerEngagementRoutes(app: Application, {service, requireAdmin, enabled}: {
    service: ReturnType<typeof createEngagementService>; requireAdmin: RequestHandler; enabled: () => boolean;
}) {
    const handle = (work: (req: Request, res: Response, actorId: number) => unknown): RequestHandler => async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            if (!enabled()) throw new PortalError(503, 'ENGAGEMENT_FIXTURES_DISABLED', 'Chưa bật thử nghiệm hội viên và thông báo.');
            verifiedPlaceContentActor(req);
            const {adminAccount, adminAuthMode} = req as Request & {adminAccount?: {id: number; mustChangePassword: boolean}; adminAuthMode?: string};
            if (adminAuthMode !== 'database' || !adminAccount || adminAccount.mustChangePassword ||
                !Number.isSafeInteger(adminAccount.id) || adminAccount.id < 1) {
                throw new PortalError(403, 'DATABASE_ACCOUNT_REQUIRED', 'Cần tài khoản quản trị staging hợp lệ.');
            }
            if (req.method === 'POST') requirePlaceContentSameOrigin(req);
            if (Object.keys(req.query).length) invalid('Tham số không được hỗ trợ.');
            await work(req, res, adminAccount.id);
        } catch (error) {
            if (error instanceof PortalError || error instanceof PlaceContentError || error instanceof GovernanceError || error instanceof ReleaseError) {
                res.status(error.status).json({code: error.code, error: error.message});
                return;
            }
            console.error('Engagement fixture request failed', req.method, req.route?.path);
            res.status(500).json({code: 'ENGAGEMENT_FIXTURE_FAILED', error: 'Không hoàn tất được thao tác thử nghiệm.'});
        }
    };
    const program = (req: Request) => ({partnerId: req.params.partnerId, programId: req.params.programId});
    const target = (req: Request) => ({...program(req), subjectId: req.params.subjectId});

    app.get(engagementAdminPath, requireAdmin, handle((_req, res) => res.json(engagementCatalog)));
    app.get(subjects, requireAdmin, handle(async (req, res) => res.json(await service.list(program(req)))));
    app.post(subjects, requireAdmin, handle(async (req, res, actorId) => {
        object(req.body, []);
        res.status(201).json(await service.create(program(req), actorId));
    }));
    app.get(subject, requireAdmin, handle(async (req, res) => res.json(await service.read(target(req)))));
    app.post(`${subject}/membership`, requireAdmin, handle(async (req, res, actorId) =>
        res.json(await service.membership(target(req), req.body, actorId))));
    app.post(`${subject}/preferences`, requireAdmin, handle(async (req, res, actorId) =>
        res.json(await service.preferences(target(req), req.body, actorId))));
    app.post(`${subject}/campaigns`, requireAdmin, handle(async (req, res, actorId) =>
        res.json(await service.campaign(target(req), req.body, actorId))));
    app.post(`${subject}/campaigns/:eventId/deliver`, requireAdmin, handle(async (req, res, actorId) =>
        res.json(await service.deliver(target(req), req.params.eventId, req.body, actorId))));
    app.post(`${subject}/delete`, requireAdmin, handle(async (req, res, actorId) =>
        res.json(await service.remove(target(req), req.body, actorId))));
}
