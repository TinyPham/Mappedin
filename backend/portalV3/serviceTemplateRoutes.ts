import type { Application, Request, RequestHandler, Response } from 'express';
import { PlaceContentError } from '../places/placeContentModel';
import { requirePlaceContentSameOrigin, verifiedPlaceContentActor } from '../places/placeContentRoutes';
import { ReleaseError } from '../releases/manifest';
import { id, integer, invalid, object, PortalError } from './model';
import { assertServiceTemplateRevision, DEFAULT_SERVICE_TEMPLATE_PAGE, MAX_SERVICE_TEMPLATE_PAGE,
    MAX_SERVICE_TEMPLATE_OFFSET, MAX_SERVICE_TEMPLATE_REVISION, validateServiceTemplate } from './serviceTemplateModel';
import type { ServiceTemplateRepository } from './serviceTemplateRepository';
import { ServiceValidationError } from './services';

const path = '/api/admin/v3/service-templates';
type AdminRequest = Request & { adminAuthMode?: string; adminAccount?: { mustChangePassword?: boolean } };
const revision = (value: unknown) => integer(value, 1, MAX_SERVICE_TEMPLATE_REVISION);

function pageNumber(value: unknown, fallback: number, min: number, max: number) {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^\d{1,10}$/.test(value)) invalid('Tham số phân trang không hợp lệ.');
    return integer(Number(value), min, max);
}

export function registerServiceTemplateRoutes(app: Application, { repository, requireAdmin, enabled }: {
    repository: ServiceTemplateRepository; requireAdmin: RequestHandler; enabled: () => boolean;
}) {
    const noStore: RequestHandler = (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
    const handle = (work: (req: Request, res: Response, actor: string) => Promise<unknown>,
        paginate = false): RequestHandler => async (req, res) => {
        try {
            if (!enabled()) throw new PortalError(503, 'SERVICE_TEMPLATES_DISABLED', 'Chưa bật quản lý mẫu dịch vụ trên staging.');
            const actor = verifiedPlaceContentActor(req);
            const { adminAuthMode, adminAccount } = req as AdminRequest;
            if (adminAuthMode !== 'database' || !adminAccount) {
                throw new PortalError(403, 'DATABASE_ACCOUNT_REQUIRED', 'Cần tài khoản quản trị staging để quản lý mẫu dịch vụ.');
            }
            if (adminAccount.mustChangePassword) {
                throw new PortalError(403, 'PASSWORD_CHANGE_REQUIRED', 'Cần đổi mật khẩu trước khi quản lý mẫu dịch vụ.');
            }
            if (req.method === 'POST') requirePlaceContentSameOrigin(req);
            if ((!paginate && req.originalUrl.includes('?')) ||
                (paginate && Object.keys(req.query).some(key => key !== 'offset' && key !== 'limit'))) {
                invalid('Tham số không được hỗ trợ.');
            }
            await work(req, res, actor);
        } catch (error) {
            if (error instanceof PortalError || error instanceof PlaceContentError ||
                error instanceof ReleaseError || error instanceof ServiceValidationError) {
                return void res.status(error.status).json({ code: error.code, error: error.message });
            }
            console.error('Service template request failed', req.method, req.route?.path, (error as { code?: string })?.code ?? 'internal');
            res.status(500).json({ code: 'SERVICE_TEMPLATE_FAILED', error: 'Không hoàn tất được thao tác với mẫu dịch vụ.' });
        }
    };

    app.get(path, noStore, requireAdmin, handle(async (req, res) => res.json(await repository.list(
        pageNumber(req.query.offset, 0, 0, MAX_SERVICE_TEMPLATE_OFFSET),
        pageNumber(req.query.limit, DEFAULT_SERVICE_TEMPLATE_PAGE, 1, MAX_SERVICE_TEMPLATE_PAGE)
    )), true));
    app.get(path + '/:id', noStore, requireAdmin, handle(async (req, res) => res.json(await repository.get(id(req.params.id)))));
    app.post(path, noStore, requireAdmin, handle(async (req, res, actor) => {
        res.status(201).json(await repository.create(validateServiceTemplate(req.body), actor));
    }));
    app.post(path + '/preview', noStore, requireAdmin, handle(async (req, res) => {
        res.json({ template: validateServiceTemplate(req.body) });
    }));
    app.post(path + '/:id', noStore, requireAdmin, handle(async (req, res, actor) => {
        const body = object(req.body, ['expectedRevision', 'template']);
        res.json(await repository.update(id(req.params.id), revision(body.expectedRevision), validateServiceTemplate(body.template), actor));
    }));
    app.post(path + '/:id/archive', noStore, requireAdmin, handle(async (req, res, actor) => {
        const body = object(req.body, ['expectedRevision']);
        res.json(await repository.archive(id(req.params.id), revision(body.expectedRevision), actor));
    }));
    app.post(path + '/:id/use', noStore, requireAdmin, handle(async (req, res) => {
        const expected = revision(object(req.body, ['expectedRevision']).expectedRevision);
        const template = await repository.get(id(req.params.id));
        assertServiceTemplateRevision(template, expected);
        res.json({ template, value: structuredClone(template.value) });
    }));
}
