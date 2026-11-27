import type sql from 'mssql';
import { stagingTransaction } from './manifestRepository';
import { runScheduledRelease } from './wp19ReleaseRepository';

/** Optional local staging worker. The transaction owns the claim and effect. */
export function startWp19Scheduler(dependencies: {
    getDbConnection: () => Promise<sql.ConnectionPool | null>;
    sql: typeof import('mssql');
    enabled: () => boolean;
}) {
    let active: Promise<void> | undefined;
    let stopping = false;
    const tick = async () => {
        const db = await dependencies.getDbConnection();
        if (!db || !dependencies.enabled() || stopping) return;
        const due = await stagingTransaction(db, dependencies.sql, true, async tx =>
            (await tx.request().query<{ApprovalId:string}>(`
                SELECT TOP (5) ApprovalId FROM dbo.PortalWp19ReleaseApprovals
                WHERE SiteId=N'default' AND ChannelId=N'internal-test'
                    AND Status=N'scheduled' AND RunAt<=SYSUTCDATETIME()
                ORDER BY RunAt, ApprovalId`)).recordset);
        for (const row of due) {
            if (stopping || !dependencies.enabled()) return;
            try {
                await stagingTransaction(db, dependencies.sql, true, tx =>
                    runScheduledRelease(tx, dependencies.sql, {
                        scope: {siteId:'default', channelId:'internal-test'},
                        approvalId: row.ApprovalId.toLowerCase(),
                        actor: 'wp19-staging-scheduler'
                    }), true);
            } catch {
                console.error('[WP19] Staging schedule attempt failed; transaction retained for retry.');
            }
        }
    };
    const timer = setInterval(() => {
        if (active || stopping || !dependencies.enabled()) return;
        active = tick().catch(() => {
            console.error('[WP19] Unable to read due staging approvals; will retry.');
        }).finally(() => { active = undefined; });
    }, 5000);
    timer.unref();
    return async () => {
        stopping = true;
        clearInterval(timer);
        await active;
    };
}
