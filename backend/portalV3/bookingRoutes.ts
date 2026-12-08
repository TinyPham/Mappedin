import type {Application,Request,Response,RequestHandler} from 'express';
import {createHash} from 'node:crypto';
import {verifiedPlaceContentActor,requirePlaceContentSameOrigin} from '../places/placeContentRoutes';
import {PlaceContentError} from '../places/placeContentModel';
import {ReleaseError} from '../releases/manifest';
import {BookingError,type BookingIntent,type BookingScope} from './booking';
import {bookingPublicView,parseFixtureOutcome} from './bookingFixtures';
import type {createBookingRepository} from './bookingRepository';
import {PortalError,channel,id,integer,invalid,missing,object,text} from './model';

type PublicBookingRepository={
    startBooking(scope:BookingScope,serviceId:string,actionKey:string,idempotencyKey:string,releaseId:string,clock:Date):Promise<{intent:BookingIntent;url:string|null}>;
    bookingStatus(scope:BookingScope,intentId:string,cancel:boolean,clock:Date):Promise<BookingIntent>;
};
export function registerBookingRoutes(app:Application,{repository,requireAdmin,site,publicRepository,now=()=>new Date()}:{
    repository:ReturnType<typeof createBookingRepository>;requireAdmin:RequestHandler;site:string;publicRepository?:PublicBookingRepository;now?:()=>Date;
}) {
    const handle=(work:(req:Request,res:Response)=>Promise<unknown>):RequestHandler=>async(req,res)=>{
        res.set('Cache-Control','no-store');
        try {await work(req,res);} catch(error) {
            if(error instanceof BookingError) {res.status(error.code==='INVALID_BOOKING'?400:error.code==='BOOKING_SCOPE_MISMATCH'?404:error.code==='BOOKING_FIXTURE_REQUIRED'?403:409).json({code:error.code,error:error.message});return;}
            if(error instanceof PortalError||error instanceof PlaceContentError||error instanceof ReleaseError) {res.status(error.status).json({code:error.code,error:error.message});return;}
            console.error('Booking operation failed',req.method,req.route?.path,(error as any)?.code??'internal');
            res.status(500).json({code:'BOOKING_OPERATION_FAILED',error:'Không hoàn tất được thao tác đặt chỗ.'});
        }
    };
    const actor=(req:Request)=>{
        const account=verifiedPlaceContentActor(req);
        if((req as any).adminAuthMode!=='database') throw new PortalError(403,'DATABASE_ACCOUNT_REQUIRED','Cần dùng tài khoản quản trị staging.');
        if((req as any).adminAccount?.mustChangePassword) throw new PortalError(403,'PASSWORD_CHANGE_REQUIRED','Cần đổi mật khẩu.');
        if(req.method==='POST') requirePlaceContentSameOrigin(req);
        return account;
    };
    const query=(req:Request,allowed:string[])=>{if(Object.keys(req.query).some(key=>!allowed.includes(key))) invalid('Tham số không được hỗ trợ.');};
    const count=(raw:unknown,fallback:number,min:number,max:number)=>raw===undefined?fallback:typeof raw==='string'&&/^\d+$/.test(raw)?integer(Number(raw),min,max):invalid('Phân trang không hợp lệ.');
    const base='/api/admin/v3/bookings/:channel';
    app.get(base,requireAdmin,handle(async(req,res)=>{
        actor(req);
        if(req.query.summary!==undefined) {
            query(req,['summary']);
            if(req.query.summary!=='true') invalid('Tham số tổng hợp không hợp lệ.');
            return res.json(await repository.summary(channel(req.params.channel),now()));
        }
        query(req,['offset','limit']);
        return res.json(await repository.list(channel(req.params.channel),now(),count(req.query.offset,0,0,100000),count(req.query.limit,50,1,100)));
    }));
    app.get(base+'/:id/events',requireAdmin,handle(async(req,res)=>{actor(req);query(req,[]);res.json(await repository.history(channel(req.params.channel),id(req.params.id)));}));
    app.post(base+'/:id/fixture-outcome',requireAdmin,handle(async(req,res)=>{const account=actor(req);query(req,[]);res.json(await repository.fixtureOutcome(channel(req.params.channel),id(req.params.id),parseFixtureOutcome(req.body),account,now()));}));

    // Omit publicRepository when the existing Portal V3 public routes are registered.
    if(!publicRepository) return;
    const publicBase='/api/v1/sites/:siteId/channels/:channel/bookings';
    const scope=(req:Request):BookingScope=>{
        if(req.params.siteId!==site) return missing();
        const target=channel(req.params.channel),token=req.get('X-Booking-Session');
        if(!token||!(/^[a-f0-9]{64}$/.test(token))) throw new PortalError(401,'BOOKING_SESSION_REQUIRED','Cần phiên đặt chỗ hợp lệ.');
        return {siteId:site,channel:target,subjectId:createHash('sha256').update(token).digest('hex')};
    };
    app.post(publicBase,handle(async(req,res)=>{requirePlaceContentSameOrigin(req);query(req,[]);const owner=scope(req),body=object(req.body,['serviceId','actionKey','idempotencyKey','releaseId']);
        const result=await publicRepository.startBooking(owner,id(body.serviceId),text(body.actionKey,160),id(body.idempotencyKey),id(body.releaseId),now());res.json({intent:bookingPublicView(result.intent),url:result.url});}));
    app.get(publicBase+'/:id',handle(async(req,res)=>{query(req,[]);res.json({intent:bookingPublicView(await publicRepository.bookingStatus(scope(req),id(req.params.id),false,now()))});}));
    app.post(publicBase+'/:id/cancel',handle(async(req,res)=>{requirePlaceContentSameOrigin(req);query(req,[]);object(req.body,[]);res.json({intent:bookingPublicView(await publicRepository.bookingStatus(scope(req),id(req.params.id),true,now()))});}));
}
