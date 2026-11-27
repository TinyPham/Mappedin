import type sql from 'mssql';
import {stagingTransaction} from '../releases/manifestRepository';
import {expireBookingIntent,type BookingIntent} from './booking';
import {applyFixtureOutcome,bookingAdminView,type FixtureOutcome} from './bookingFixtures';
import {conflict,missing,type Channel} from './model';

export function createBookingRepository({pool,sql:types,site}:{pool:sql.ConnectionPool;sql:typeof import('mssql');site:string}) {
    const transaction=<T>(work:(tx:sql.Transaction)=>Promise<T>)=>stagingTransaction(pool,types,true,work,true);
    const scoped=(tx:sql.Transaction,channel:Channel)=>tx.request().input('site',types.NVarChar(50),site).input('channel',types.VarChar(12),channel);
    const where='SiteId=@site AND ChannelId=@channel AND IntentId=@intent';
    const decode=(row:{ValueJson:string})=>JSON.parse(row.ValueJson) as BookingIntent;
    return {
        async list(channel:Channel,clock:Date,offset=0,limit=50) {return transaction(async tx=>{
            // Reconcile pending expiry before listing, including intents outside the current page.
            await scoped(tx,channel).input('now',types.DateTime2,clock).input('ms',types.BigInt,clock.getTime()).query(`UPDATE dbo.PortalV3BookingIntents
                SET ValueJson=JSON_MODIFY(JSON_MODIFY(ValueJson,'$.status','expired'),'$.updatedAt',@ms)
                WHERE SiteId=@site AND ChannelId=@channel AND ExpiresAt<=@now AND JSON_VALUE(ValueJson,'$.status')='pending';`);
            const {recordset}=await scoped(tx,channel).input('offset',types.Int,offset).input('limit',types.Int,limit+1).query(`SELECT ValueJson FROM dbo.PortalV3BookingIntents
                WHERE SiteId=@site AND ChannelId=@channel ORDER BY ExpiresAt DESC,IntentId OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY;`);
            return {items:recordset.slice(0,limit).map(row=>bookingAdminView(decode(row))),nextOffset:recordset.length>limit?offset+limit:null};
        });},
        async fixtureOutcome(channel:Channel,intentId:string,event:FixtureOutcome,actor:string,clock:Date) {return transaction(async tx=>{
            const request=()=>scoped(tx,channel).input('intent',types.UniqueIdentifier,intentId);
            const [saved]=(await request().query(`SELECT ValueJson FROM dbo.PortalV3BookingIntents WITH (UPDLOCK,HOLDLOCK) WHERE ${where};`)).recordset;
            if(!saved) return missing('Không tìm thấy yêu cầu đặt chỗ.');
            const intent=decode(saved);
            const byEvent=()=>request().input('event',types.UniqueIdentifier,event.eventId);
            const [prior]=(await byEvent().query(`SELECT Scenario,ObservedAt FROM dbo.PortalV3BookingEvents WHERE ${where} AND EventId=@event;`)).recordset;
            if(prior) {
                if(prior.Scenario!==event.scenario||prior.ObservedAt.getTime()!==event.observedAt) conflict('BOOKING_IDEMPOTENCY_CONFLICT','Mã kết quả đã được dùng cho dữ liệu khác.');
                const current=expireBookingIntent(intent,clock.getTime());
                if(current!==intent) await request().input('value',types.NVarChar(types.MAX),JSON.stringify(current)).query(`UPDATE dbo.PortalV3BookingIntents SET ValueJson=@value WHERE ${where};`);
                return {intent:bookingAdminView(current),duplicate:true};
            }
            const next=applyFixtureOutcome(intent,event,clock.getTime());
            if(next!==intent) await request().input('value',types.NVarChar(types.MAX),JSON.stringify(next)).query(`UPDATE dbo.PortalV3BookingIntents SET ValueJson=@value WHERE ${where};`);
            await byEvent().input('scenario',types.VarChar(12),event.scenario).input('observed',types.DateTime2,new Date(event.observedAt))
                .input('received',types.DateTime2,clock).input('actor',types.NVarChar(200),actor)
                .input('before',types.VarChar(12),intent.status).input('after',types.VarChar(12),next.status).query(`INSERT dbo.PortalV3BookingEvents
                (SiteId,ChannelId,IntentId,EventId,Scenario,ObservedAt,ReceivedAt,Actor,BeforeStatus,AfterStatus)
                VALUES(@site,@channel,@intent,@event,@scenario,@observed,@received,@actor,@before,@after);`);
            return {intent:bookingAdminView(next),duplicate:false};
        });},
        async history(channel:Channel,intentId:string) {return transaction(async tx=>{
            const request=()=>scoped(tx,channel).input('intent',types.UniqueIdentifier,intentId);
            const [saved]=(await request().query(`SELECT ValueJson FROM dbo.PortalV3BookingIntents WHERE ${where};`)).recordset;
            if(!saved) return missing('Không tìm thấy yêu cầu đặt chỗ.');
            const {recordset}=await request().query(`SELECT TOP(100) EventId AS eventId,Scenario AS scenario,ObservedAt AS observedAt,ReceivedAt AS receivedAt,
                Actor AS actor,BeforeStatus AS beforeStatus,AfterStatus AS afterStatus FROM dbo.PortalV3BookingEvents WHERE ${where} ORDER BY ReceivedAt DESC,EventId;`);
            return {items:recordset};
        });}
    };
}
