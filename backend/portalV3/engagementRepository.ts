import type sql from 'mssql';
import {ReleaseError} from '../releases/manifest';
import {assertReleaseStaging, stagingTransaction} from '../releases/manifestRepository';
import {engagementCatalog, type EngagementProgram, type EngagementStore, type EngagementTarget, type FixtureSubject} from './engagementFixtures';
import {conflict, PortalError} from './model';

type StoredRow = {ValueJson: string};
const decode = (row: StoredRow): FixtureSubject => JSON.parse(row.ValueJson);

export async function assertEngagementFixtureSchema(pool: sql.ConnectionPool) {
    await assertReleaseStaging(pool);
    const [row] = (await pool.request().query<{ready: number}>(`SELECT CASE WHEN
        OBJECT_ID(N'dbo.PortalV3EngagementFixtures',N'U') IS NOT NULL
        AND OBJECT_ID(N'dbo.AdminUsers',N'U') IS NOT NULL
        AND COL_LENGTH(N'dbo.PortalV3EngagementFixtures',N'SiteId')=100
        AND COL_LENGTH(N'dbo.PortalV3EngagementFixtures',N'PartnerId')=48
        AND COL_LENGTH(N'dbo.PortalV3EngagementFixtures',N'ProgramId')=48
        AND COL_LENGTH(N'dbo.PortalV3EngagementFixtures',N'SubjectId')=16
        AND COL_LENGTH(N'dbo.PortalV3EngagementFixtures',N'ValueJson')=-1
        AND COL_LENGTH(N'dbo.PortalV3EngagementFixtures',N'CreatedAt') IS NOT NULL
        AND EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(N'dbo.PortalV3EngagementFixtures')
            AND is_primary_key=1 AND is_disabled=0)
        AND EXISTS (SELECT 1 FROM sys.check_constraints WHERE parent_object_id=OBJECT_ID(N'dbo.PortalV3EngagementFixtures')
            AND name=N'CK_PortalV3EngagementFixtures_Json' AND is_disabled=0 AND is_not_trusted=0)
        THEN 1 ELSE 0 END AS ready`)).recordset;
    if (row?.ready !== 1) throw new ReleaseError(503, 'ENGAGEMENT_FIXTURE_SCHEMA_REQUIRED',
        'Apply database/patches/20261126_wp38_wp40_engagement_fixtures.sql to the independent staging database.');
}

export function createEngagementStore({pool, sql: types, enabled}: {
    pool: sql.ConnectionPool; sql: typeof import('mssql'); enabled: () => boolean;
}): EngagementStore {
    const transaction = <T>(work: (tx: sql.Transaction) => Promise<T>, write = false) =>
        stagingTransaction(pool, types, enabled(), work, write);
    const inProgram = 'SiteId=@site AND PartnerId=@partner AND ProgramId=@program';
    const bySubject = `${inProgram} AND SubjectId=@subject`;
    const scope = (tx: sql.Transaction, site: string, program: EngagementProgram) =>
        tx.request().input('site', types.NVarChar(50), site).input('partner', types.VarChar(48), program.partnerId)
            .input('program', types.VarChar(48), program.programId);
    const key = (tx: sql.Transaction, site: string, target: EngagementTarget) =>
        scope(tx, site, target).input('subject', types.UniqueIdentifier, target.subjectId);
    async function read(tx: sql.Transaction, site: string, target: EngagementTarget) {
        const [row] = (await key(tx, site, target).query<StoredRow>(
            `SELECT ValueJson FROM dbo.PortalV3EngagementFixtures WHERE ${bySubject}`)).recordset;
        return row ? decode(row) : null;
    }
    async function requireActiveAdmin(tx: sql.Transaction, actorId: number) {
        const [account] = (await tx.request().input('id', types.Int, actorId).query(`
            SELECT Id FROM dbo.AdminUsers WHERE Id=@id AND Role=N'admin' AND IsActive=1 AND MustChangePassword=0`)).recordset;
        if (!account) throw new PortalError(403, 'DATABASE_ACCOUNT_REQUIRED', 'Cần tài khoản quản trị staging hợp lệ.');
    }

    return {
        create: (site, subject, actorId) => transaction(async tx => {
            await requireActiveAdmin(tx, actorId);
            const [{count}] = (await scope(tx, site, subject).query<{count: number}>(
                `SELECT COUNT(*) AS [count] FROM dbo.PortalV3EngagementFixtures WHERE ${inProgram}`)).recordset;
            if (count >= engagementCatalog.subjectLimit) conflict('SUBJECT_LIMIT', 'Chương trình đã đạt giới hạn hồ sơ thử nghiệm.');
            await key(tx, site, subject).input('value', types.NVarChar(types.MAX), JSON.stringify(subject)).query(`
                INSERT dbo.PortalV3EngagementFixtures(SiteId, PartnerId, ProgramId, SubjectId, ValueJson)
                VALUES (@site, @partner, @program, @subject, @value)`);
        }, true),
        list: (site, program) => transaction(async tx => (await scope(tx, site, program).query<StoredRow>(`
            SELECT ValueJson FROM dbo.PortalV3EngagementFixtures WHERE ${inProgram}
            ORDER BY CreatedAt DESC, SubjectId`)).recordset.map(decode)),
        read: (site, target) => transaction(tx => read(tx, site, target)),
        change: (site, target, actorId, update) => transaction(async tx => {
            // A staging write transaction holds the exclusive release lock from read through receipt or deletion.
            await requireActiveAdmin(tx, actorId);
            const current = await read(tx, site, target);
            const {next, result} = update(current);
            if (next === current) return result;
            const request = key(tx, site, target);
            if (next === null) await request.query(`DELETE FROM dbo.PortalV3EngagementFixtures WHERE ${bySubject}`);
            else await request.input('value', types.NVarChar(types.MAX), JSON.stringify(next)).query(`
                UPDATE dbo.PortalV3EngagementFixtures SET ValueJson=@value WHERE ${bySubject}`);
            return result;
        }, true)
    };
}
