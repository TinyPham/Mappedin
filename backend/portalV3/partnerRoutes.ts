import type {Application,Request,RequestHandler,Response} from 'express';
import {requirePlaceContentSameOrigin,verifiedPlaceContentActor} from '../places/placeContentRoutes';
import {PortalError,id,integer,invalid,list,object,text} from './model';
import type {createPartnerRepository} from './partnerRepository';

type Repository=ReturnType<typeof createPartnerRepository>;
const admin='/api/admin/v3/partner-trial',trial='/api/partner/v3/trial';
const revision=(value:unknown)=>integer(value,0,2147483646);
function baseVersion(value:unknown) {
    if(typeof value!=='string'||!/^[a-f0-9]{64}$/.test(value)) invalid('Cần mã đối chiếu của nội dung gốc.');
    return value;
}
function token(req:Request) {
    const value=req.get('authorization')??'';
    const match=/^Bearer ([A-Za-z0-9_-]{43})$/.exec(value);
    if(!match) throw new PortalError(401,'PARTNER_AUTH_REQUIRED','Cần mã truy cập thử nghiệm.');
    return match[1];
}
function staff(req:Request) {
    const username=verifiedPlaceContentActor(req),account=(req as any).adminAccount;
    if((req as any).adminAuthMode!=='database'||!account||!Number.isSafeInteger(account.id)||account.mustChangePassword)
        throw new PortalError(403,'DATABASE_ACCOUNT_REQUIRED','Cần tài khoản quản trị staging hợp lệ.');
    return {username,id:account.id as number};
}
export function registerPartnerRoutes(app:Application,{repository,requireAdmin,enabled,now=()=>new Date()}:{
    repository:Repository;requireAdmin:RequestHandler;enabled:()=>boolean;now?:()=>Date
}) {
    const handler=(work:(req:Request,res:Response)=>Promise<unknown>):RequestHandler=>async(req,res)=>{
        res.set('Cache-Control','no-store');
        try {
            if(!enabled()) throw new PortalError(503,'PARTNER_TRIAL_DISABLED','Chưa bật thử nghiệm đối tác trên staging.');
            if(req.method==='POST') requirePlaceContentSameOrigin(req);
            await work(req,res);
        } catch(error) {
            const e=error as {status?:number;code?:string;message?:string};
            if(typeof e.status==='number'&&e.status>=400&&e.status<600&&typeof e.code==='string')
                return void res.status(e.status).json({code:e.code,error:e.message});
            console.error('Partner trial request failed',req.method,req.route?.path,e.code??'internal');
            res.status(500).json({code:'PARTNER_OPERATION_FAILED',error:'Không hoàn tất được thao tác. Vui lòng thử lại.'});
        }
    };
    app.get(trial,handler(async(req,res)=>res.json(await repository.overview(token(req),now()))));
    app.post(trial+'/proposals',handler(async(req,res)=>{
        const bearer=token(req),body=object(req.body,['placeId','kind','value','expectedBaseRevision','expectedBaseVersion']);
        res.status(201).json(await repository.submit(bearer,id(body.placeId),body.kind,body.value,
            revision(body.expectedBaseRevision),baseVersion(body.expectedBaseVersion),now()));
    }));
    app.post(trial+'/proposals/:id/resubmit',handler(async(req,res)=>{
        const bearer=token(req),body=object(req.body,['expectedRevision','value','expectedBaseRevision','expectedBaseVersion']);
        res.json(await repository.revise(bearer,id(req.params.id),revision(body.expectedRevision),body.value,
            revision(body.expectedBaseRevision),baseVersion(body.expectedBaseVersion),now()));
    }));
    app.get(admin+'/access',requireAdmin,handler(async(req,res)=>res.json({items:await repository.listAccess(staff(req))})));
    app.post(admin+'/access',requireAdmin,handler(async(req,res)=>{
        const actor=staff(req),body=object(req.body,['partnerId','placeIds','assetIds']);
        res.status(201).json(await repository.issueAccess(actor,id(body.partnerId),
            [...new Set(list(body.placeIds,100,id))],[...new Set(list(body.assetIds,100,id))],now()));
    }));
    app.post(admin+'/access/:id/revoke',requireAdmin,handler(async(req,res)=>{
        const actor=staff(req),body=object(req.body,['expectedRevision']);
        res.json(await repository.revokeAccess(actor,id(req.params.id),revision(body.expectedRevision)));
    }));
    app.get(admin+'/proposals',requireAdmin,handler(async(req,res)=>res.json({items:await repository.listReview(staff(req))})));
    app.get(admin+'/proposals/:id',requireAdmin,handler(async(req,res)=>res.json(await repository.reviewDetail(staff(req),id(req.params.id),now()))));
    app.post(admin+'/proposals/:id/:action',requireAdmin,handler(async(req,res)=>{
        const actor=staff(req),body=object(req.body,['expectedRevision','note','publishAt']),action=req.params.action;
        if(action!=='approve'&&action!=='reject'&&action!=='request-changes'&&action!=='schedule'&&action!=='apply') invalid('Thao tác không hợp lệ.');
        if(body.note!==undefined&&action!=='reject'&&action!=='request-changes') invalid('Ghi chú chỉ dùng khi yêu cầu sửa hoặc từ chối.');
        if(body.publishAt!==undefined&&action!=='schedule') invalid('Chỉ dùng thời điểm áp dụng khi lên lịch.');
        const note=body.note===undefined?null:text(body.note,500);
        const publishAt=action==='schedule'?integer(body.publishAt,0,8640000000000000):undefined;
        res.json(await repository.review(actor,id(req.params.id),action,revision(body.expectedRevision),now(),note,publishAt));
    }));
}

