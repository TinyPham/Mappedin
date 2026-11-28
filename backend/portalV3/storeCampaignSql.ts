import type sql from 'mssql';
import type { Campaign } from './commerce';
import type { StoreCampaignState } from './storeCampaignPolicy';
import { conflict } from './model';

export type StoreCampaignEntry = StoreCampaignState & { id: string; submittedBy: number };
type CampaignRow = { CampaignId: string; Revision: number; Status: StoreCampaignState['status']; ValueJson: string;
    SubmittedBy: number; PublishedRevision: number | null; PublishedJson: string | null };
const fields = 'CampaignId,Revision,Status,ValueJson,SubmittedBy,PublishedRevision,PublishedJson';
const mapEntry = (row: CampaignRow): StoreCampaignEntry => ({ id: row.CampaignId.toLowerCase(), revision: row.Revision,
    status: row.Status, value: JSON.parse(row.ValueJson) as Campaign, submittedBy: row.SubmittedBy,
    published: row.PublishedRevision === null || row.PublishedJson === null ? null
        : { revision: row.PublishedRevision, value: JSON.parse(row.PublishedJson) as Campaign } });

export function createStoreCampaignSql(types: typeof sql, site: string) {
    const scoped = (tx: sql.Transaction) => tx.request().input('site', types.NVarChar(50), site);
    const byId = (tx: sql.Transaction, id: string) => scoped(tx).input('id', types.UniqueIdentifier, id);
    return {
        async list(tx: sql.Transaction) {
            const result = await scoped(tx).query<CampaignRow>(`SELECT ${fields} FROM dbo.ScopedCampaigns WHERE SiteId=@site ORDER BY UpdatedAt DESC,CampaignId;`);
            return result.recordset.map(mapEntry);
        },
        async get(tx: sql.Transaction, id: string) {
            const [row] = (await byId(tx, id).query<CampaignRow>(`SELECT ${fields} FROM dbo.ScopedCampaigns WHERE SiteId=@site AND CampaignId=@id;`)).recordset;
            return row ? mapEntry(row) : null;
        },
        async published(tx: sql.Transaction) {
            const result = await scoped(tx).query<Pick<CampaignRow, 'CampaignId' | 'PublishedRevision' | 'PublishedJson'>>(`
                SELECT CampaignId,PublishedRevision,PublishedJson FROM dbo.ScopedCampaigns
                WHERE SiteId=@site AND PublishedRevision IS NOT NULL ORDER BY CampaignId;`);
            return result.recordset.map(row => ({ id: row.CampaignId.toLowerCase(), revision: row.PublishedRevision!, value: JSON.parse(row.PublishedJson!) as Campaign }));
        },
        async save(tx: sql.Transaction, id: string, previous: StoreCampaignEntry | null, next: StoreCampaignState, submittedBy: number) {
            const request = byId(tx, id).input('revision', types.Int, next.revision).input('status', types.VarChar(9), next.status)
                .input('value', types.NVarChar(types.MAX), JSON.stringify(next.value)).input('author', types.Int, submittedBy)
                .input('publishedRevision', types.Int, next.published?.revision ?? null)
                .input('published', types.NVarChar(types.MAX), next.published ? JSON.stringify(next.published.value) : null);
            const result = previous ? await request.input('expected', types.Int, previous.revision).query(`
                UPDATE dbo.ScopedCampaigns SET Revision=@revision, Status=@status, ValueJson=@value, SubmittedBy=@author,
                    PublishedRevision=@publishedRevision,PublishedJson=@published,UpdatedAt=SYSUTCDATETIME()
                WHERE SiteId=@site AND CampaignId=@id AND Revision=@expected;`)
                : await request.query(`INSERT dbo.ScopedCampaigns(SiteId,CampaignId,Revision,Status,ValueJson,SubmittedBy,PublishedRevision,PublishedJson)
                    VALUES(@site,@id,@revision,@status,@value,@author,@publishedRevision,@published);`);
            if (result.rowsAffected[0] !== 1) conflict('REVISION_CHANGED', 'Ưu đãi đã thay đổi. Tải lại trước khi lưu.');
            return { id, ...next, submittedBy };
        }
    };
}
