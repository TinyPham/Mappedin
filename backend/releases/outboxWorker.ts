import {randomUUID} from 'node:crypto';
import type sql from 'mssql';
import {ReleaseError} from './manifest';
import {stagingTransaction} from './manifestRepository';

// At-least-once transport, durable idempotent consumer. A stopped process leaves
// a time-limited claim; another instance can retry it. No in-memory cache is authority.
export async function drainReleaseOutbox(pool:sql.ConnectionPool,types:typeof import('mssql'),options:{
    enabled:boolean;limit?:number;afterConsume?:(event:any)=>Promise<void>}) {
    const limit=options.limit??100;
    if(!Number.isSafeInteger(limit)||limit<1||limit>1000) throw new ReleaseError(400,'INVALID_LIMIT','Invalid outbox limit.');
    let delivered=0;
    for(let index=0;index<limit;index++) {
        const claimToken=randomUUID();
        const event=await stagingTransaction(pool,types,options.enabled,async tx=>{
            return (await tx.request().input('token',types.UniqueIdentifier,claimToken).query(`
                ;WITH candidate AS (
                    SELECT TOP(1) * FROM dbo.PortalReleaseOutbox WITH(UPDLOCK,ROWLOCK)
                    WHERE DeliveredAt IS NULL AND AvailableAt<=SYSUTCDATETIME()
                        AND (ClaimedUntil IS NULL OR ClaimedUntil<SYSUTCDATETIME())
                    ORDER BY CreatedAt,EventId
                ) UPDATE candidate SET ClaimToken=@token,ClaimedUntil=DATEADD(second,30,SYSUTCDATETIME()),Attempts=Attempts+1
                    OUTPUT inserted.*;`)).recordset[0];
        },true);
        if(!event) break;
        try {
            await stagingTransaction(pool,types,options.enabled,async tx=>{
                const payload=JSON.parse(event.PayloadJson);
                if(payload.eventId.toLowerCase()!==event.EventId.toLowerCase()||payload.siteId!==event.SiteId||
                    payload.channelId!==event.ChannelId||payload.revision!==event.Revision||
                    payload.releaseId!==event.ReleaseId.toLowerCase()) throw new Error('OUTBOX_INTEGRITY');
                const req=()=>tx.request().input('id',types.UniqueIdentifier,event.EventId)
                    .input('site',types.NVarChar(50),event.SiteId).input('channel',types.NVarChar(50),event.ChannelId)
                    .input('revision',types.Int,event.Revision).input('release',types.UniqueIdentifier,event.ReleaseId);
                const seen=(await req().query(`SELECT EventId FROM dbo.PortalReleaseEventReceipts
                    WHERE EventId=@id AND ConsumerId=N'staging-reader-v1'`)).recordset.length>0;
                if(seen) return;
                // Late events cannot replace a newer head. Readers still resolve assignment
                // directly in SQL, so invalidation delay never mixes snapshot components.
                await req().query(`UPDATE dbo.PortalReleaseReaderHeads SET Revision=@revision,ReleaseId=@release
                    WHERE SiteId=@site AND ChannelId=@channel AND Revision<@revision;
                    IF NOT EXISTS(SELECT 1 FROM dbo.PortalReleaseReaderHeads WHERE SiteId=@site AND ChannelId=@channel)
                        INSERT dbo.PortalReleaseReaderHeads(SiteId,ChannelId,Revision,ReleaseId) VALUES(@site,@channel,@revision,@release);
                    INSERT dbo.PortalReleaseEventReceipts(EventId,ConsumerId) VALUES(@id,N'staging-reader-v1');`);
            },true);
        } catch(error) {
            await stagingTransaction(pool,types,options.enabled,async tx=>{
                await tx.request().input('id',types.UniqueIdentifier,event.EventId).input('token',types.UniqueIdentifier,claimToken)
                    .query(`UPDATE dbo.PortalReleaseOutbox SET ClaimToken=NULL,ClaimedUntil=NULL,
                        AvailableAt=DATEADD(second,CASE WHEN Attempts>6 THEN 300 ELSE POWER(2,Attempts) END,SYSUTCDATETIME()),
                        LastError=N'CONSUMER_FAILED' WHERE EventId=@id AND ClaimToken=@token AND DeliveredAt IS NULL`);
            },true);
            throw error;
        }
        // Crash-injection seam is deliberately after the consumer commit, before ACK.
        await options.afterConsume?.(event);
        await stagingTransaction(pool,types,options.enabled,async tx=>{
            await tx.request().input('id',types.UniqueIdentifier,event.EventId).input('token',types.UniqueIdentifier,claimToken)
                .query(`UPDATE dbo.PortalReleaseOutbox SET DeliveredAt=SYSUTCDATETIME(),ClaimToken=NULL,ClaimedUntil=NULL,LastError=NULL
                    WHERE EventId=@id AND ClaimToken=@token AND DeliveredAt IS NULL`);
        },true);
        delivered++;
    }
    return {delivered};
}
