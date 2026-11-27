import type {Application,Request,RequestHandler,Response} from 'express';
import {requirePlaceContentSameOrigin,verifiedPlaceContentActor} from '../places/placeContentRoutes';
import {PlaceContentError} from '../places/placeContentModel';
import {ReleaseError} from '../releases/manifest';
import {PortalError,invalid,object,text} from './model';
import {ServiceValidationError} from './services';
import {AvailabilityValidationError} from './availability';
import type {createProviderRepository} from './providerRepository';
import {parseRestPullCommand} from './providerRestPull';

type Dependencies={providerRepository:ReturnType<typeof createProviderRepository>;requireAdmin:RequestHandler;now?:()=>Date};

export function registerProviderRoutes(app:Application,{providerRepository,requireAdmin,now=()=>new Date()}:Dependencies) {
    const base='/api/admin/v3/providers';
    const handler=(write:boolean,work:(req:Request,res:Response,actor:string)=>Promise<unknown>):RequestHandler=>async(req,res)=>{
        res.set('Cache-Control','no-store');
        try {
            const actor=verifiedPlaceContentActor(req);
            if((req as any).adminAuthMode!=='database') throw new PortalError(403,'DATABASE_ACCOUNT_REQUIRED','Cần dùng tài khoản quản trị trong staging.');
            if((req as any).adminAccount?.mustChangePassword) throw new PortalError(403,'PASSWORD_CHANGE_REQUIRED','Cần đổi mật khẩu trước khi tiếp tục.');
            if(write) requirePlaceContentSameOrigin(req);
            if(Object.keys(req.query).length) throw new PortalError(400,'INVALID_INPUT','Tham số không được hỗ trợ.');
            await work(req,res,actor);
        } catch(error) {
            if(error instanceof PortalError||error instanceof PlaceContentError||error instanceof ReleaseError||
                error instanceof AvailabilityValidationError||error instanceof ServiceValidationError) {
                return void res.status(error.status).json({code:error.code,error:error.message});
            }
            console.error('Provider operation failed',req.method,req.route?.path,(error as any)?.code??'internal');
            res.status(500).json({code:'PROVIDER_OPERATION_FAILED',error:'Không hoàn tất được thao tác nguồn kết nối.'});
        }
    };
    app.get(base+'/overview',requireAdmin,handler(false,async(_req,res)=>{
        res.json(await providerRepository.overview(now()));
    }));
    app.post(base+'/mapping/preview',requireAdmin,handler(true,async(req,res)=>{
        res.json(await providerRepository.previewMapping(req.body));
    }));
    app.post(base+'/mapping/apply',requireAdmin,handler(true,async(req,res,actor)=>{
        const body=object(req.body,['mapping','digest']);
        res.json(await providerRepository.applyMapping(body.mapping,text(body.digest,64),actor));
    }));
    app.post(base+'/:key/reconcile',requireAdmin,handler(true,async(req,res,actor)=>{
        res.status(202).json(await providerRepository.reconcile(text(req.params.key,160),req.body,actor,now()));
    }));
    app.post(base+'/:key/rest-pull',requireAdmin,handler(true,async(req,res,actor)=>{
        const {key}=req.params;
        if(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(key)) invalid('Mã nguồn kết nối không hợp lệ.');
        res.status(202).json(await providerRepository.restPull(key,parseRestPullCommand(req.body),actor,now()));
    }));
}
