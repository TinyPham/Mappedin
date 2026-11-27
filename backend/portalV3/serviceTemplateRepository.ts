import { randomUUID } from 'node:crypto';
import type sql from 'mssql';
import { stagingTransaction } from '../releases/manifestRepository';
import { conflict, integer, missing, PortalError } from './model';
import { assertServiceTemplateRevision, MAX_SERVICE_TEMPLATE_OFFSET, MAX_SERVICE_TEMPLATE_PAGE,
    MAX_SERVICE_TEMPLATE_REVISION, validateServiceTemplate, type ServiceTemplate, type ServiceTemplateInput } from './serviceTemplateModel';

type Sql = typeof import('mssql');
type TemplateRow = { TemplateId: string; Revision: number; ValueJson: string; UpdatedAt: Date; UpdatedBy: string };
type ArchivedTemplate = { id: string; revision: number; archived: true };
export type ServiceTemplateRepository = {
    list(offset: number, limit: number): Promise<{ items: ServiceTemplate[]; nextOffset: number | null }>;
    get(id: string): Promise<ServiceTemplate>;
    create(input: ServiceTemplateInput, actor: string): Promise<ServiceTemplate>;
    update(id: string, expectedRevision: number, input: ServiceTemplateInput, actor: string): Promise<ServiceTemplate>;
    archive(id: string, expectedRevision: number, actor: string): Promise<ArchivedTemplate>;
};

const columns = 'TemplateId, Revision, ValueJson, UpdatedAt, UpdatedBy';
const output = 'inserted.TemplateId, inserted.Revision, inserted.ValueJson, inserted.UpdatedAt, inserted.UpdatedBy';
const notFound = () => missing('Không tìm thấy mẫu dịch vụ.');
const stale = () => conflict('SERVICE_TEMPLATE_STALE', 'Mẫu đã thay đổi. Tải lại phiên bản mới nhất trước khi tiếp tục.');

function decode(row: TemplateRow): ServiceTemplate {
    try {
        return { ...validateServiceTemplate(JSON.parse(row.ValueJson)), id: row.TemplateId.toLowerCase(),
            revision: row.Revision, updatedAt: row.UpdatedAt.toISOString(), updatedBy: row.UpdatedBy };
    } catch {
        throw new PortalError(503, 'SERVICE_TEMPLATE_STORAGE_INVALID', 'Không xác minh được nội dung mẫu đã lưu.');
    }
}

export function createServiceTemplateRepository({ pool, sql: types, site, enabled }: {
    pool: sql.ConnectionPool; sql: Sql; site: string; enabled: () => boolean;
}): ServiceTemplateRepository {
    async function transaction<T>(work: (tx: sql.Transaction) => Promise<T>, write = false): Promise<T> {
        if (!enabled()) throw new PortalError(503, 'SERVICE_TEMPLATES_DISABLED', 'Chưa bật quản lý mẫu dịch vụ trên staging.');
        try {
            return await stagingTransaction(pool, types, true, work, write);
        } catch (error) {
            if ((error as { number?: number })?.number === 208) {
                throw new PortalError(503, 'SERVICE_TEMPLATE_SCHEMA_REQUIRED', 'Áp dụng migration mẫu dịch vụ trên staging.');
            }
            throw error;
        }
    }
    const scoped = (tx: sql.Transaction) => tx.request().input('site', types.NVarChar(50), site);
    const byId = (tx: sql.Transaction, id: string) => scoped(tx).input('id', types.UniqueIdentifier, id);
    const withValue = (request: sql.Request, value: ServiceTemplateInput) =>
        request.input('value', types.NVarChar(types.MAX), JSON.stringify(value));

    async function get(tx: sql.Transaction, id: string): Promise<ServiceTemplate> {
        const [row] = (await byId(tx, id).query<TemplateRow>(
            `SELECT ${columns} FROM dbo.PortalV3ServiceTemplates WHERE SiteId=@site AND TemplateId=@id AND ArchivedAt IS NULL`
        )).recordset;
        return row ? decode(row) : notFound();
    }

    async function audit(tx: sql.Transaction, actor: string, action: 'create' | 'update' | 'archive',
        before: ServiceTemplate | null, after: ServiceTemplate | ArchivedTemplate) {
        await byId(tx, after.id).input('actor', types.NVarChar(200), actor).input('action', types.VarChar(20), action)
            .input('revision', types.Int, after.revision)
            .input('before', types.NVarChar(types.MAX), before ? JSON.stringify(before) : null)
            .input('after', types.NVarChar(types.MAX), JSON.stringify(after)).query(
                `INSERT dbo.PortalV3Audit(SiteId,Kind,EntityId,Action,Actor,Revision,BeforeJson,AfterJson)
                 VALUES(@site,'service-template',@id,@action,@actor,@revision,@before,@after)`
            );
    }

    async function mutation(tx: sql.Transaction, id: string, expected: number, actor: string) {
        const before = await get(tx, id);
        assertServiceTemplateRevision(before, expected);
        if (before.revision >= MAX_SERVICE_TEMPLATE_REVISION) {
            conflict('SERVICE_TEMPLATE_REVISION_LIMIT', 'Mẫu đã đạt giới hạn phiên bản.');
        }
        return { before, request: byId(tx, id).input('expected', types.Int, expected).input('actor', types.NVarChar(200), actor) };
    }

    return {
        async list(offset, limit) {
            integer(offset, 0, MAX_SERVICE_TEMPLATE_OFFSET);
            integer(limit, 1, MAX_SERVICE_TEMPLATE_PAGE);
            return transaction(async tx => {
                const { recordset } = await scoped(tx).input('offset', types.Int, offset).input('take', types.Int, limit + 1)
                    .query<TemplateRow>(`SELECT ${columns} FROM dbo.PortalV3ServiceTemplates
                        WHERE SiteId=@site AND ArchivedAt IS NULL ORDER BY UpdatedAt DESC,TemplateId
                        OFFSET @offset ROWS FETCH NEXT @take ROWS ONLY`);
                return { items: recordset.slice(0, limit).map(decode),
                    nextOffset: recordset.length > limit && offset + limit <= MAX_SERVICE_TEMPLATE_OFFSET ? offset + limit : null };
            });
        },
        get: id => transaction(tx => get(tx, id)),
        async create(input, actor) {
            const value = validateServiceTemplate(input);
            return transaction(async tx => {
                const [row] = (await withValue(byId(tx, randomUUID()).input('actor', types.NVarChar(200), actor), value)
                    .query<TemplateRow>(`INSERT dbo.PortalV3ServiceTemplates(SiteId,TemplateId,Revision,ValueJson,UpdatedBy)
                        OUTPUT ${output} VALUES(@site,@id,1,@value,@actor)`)).recordset;
                const after = decode(row);
                await audit(tx, actor, 'create', null, after);
                return after;
            }, true);
        },
        async update(id, expected, input, actor) {
            const value = validateServiceTemplate(input);
            return transaction(async tx => {
                const { before, request } = await mutation(tx, id, expected, actor);
                const [row] = (await withValue(request, value).query<TemplateRow>(
                    `UPDATE dbo.PortalV3ServiceTemplates SET Revision=Revision+1,ValueJson=@value,UpdatedBy=@actor,UpdatedAt=SYSUTCDATETIME()
                     OUTPUT ${output} WHERE SiteId=@site AND TemplateId=@id AND Revision=@expected AND ArchivedAt IS NULL`
                )).recordset;
                if (!row) return stale();
                const after = decode(row);
                await audit(tx, actor, 'update', before, after);
                return after;
            }, true);
        },
        archive(id, expected, actor) {
            return transaction(async tx => {
                const { before, request } = await mutation(tx, id, expected, actor);
                const [row] = (await request.query<Pick<TemplateRow, 'Revision'>>(
                    `UPDATE dbo.PortalV3ServiceTemplates SET Revision=Revision+1,UpdatedBy=@actor,
                         UpdatedAt=SYSUTCDATETIME(),ArchivedAt=SYSUTCDATETIME()
                     OUTPUT inserted.Revision WHERE SiteId=@site AND TemplateId=@id AND Revision=@expected AND ArchivedAt IS NULL`
                )).recordset;
                if (!row) return stale();
                const after = { id, revision: row.Revision, archived: true as const };
                await audit(tx, actor, 'archive', before, after);
                return after;
            }, true);
        }
    };
}
