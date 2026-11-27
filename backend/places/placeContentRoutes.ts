import type {Application,Request,RequestHandler} from 'express';
import type sql from 'mssql';
import {PlaceReadError,validatePlaceId,validateSourceScope} from './placeRepository';
import {PlaceContentError,validateContentPatch} from './placeContentModel';
import {createPlaceContentService} from './placeContentRepository';

export function verifiedPlaceContentActor(req:Request):string {
    const admin=(req as any).admin;
    if(admin?.role!=='admin' || typeof admin.sub!=='string' || !admin.sub.trim() || admin.sub.length>200)
        throw new PlaceContentError(403,'CONTENT_PERMISSION_DENIED','An authenticated admin is required.');
    return admin.sub;
}
export function requirePlaceContentSameOrigin(req:Request) {
    const origin=req.get('origin');
    let valid=false;
    try {
        const url=new URL(origin??'');
        valid=Boolean(origin && origin===url.origin && url.origin===`${req.protocol}://${req.get('host')}`);
    } catch { /* Missing, opaque and malformed origins fail closed. */ }
    if(!valid || req.get('sec-fetch-site')==='cross-site')
        throw new PlaceContentError(403,'SAME_ORIGIN_REQUIRED','A same-origin Origin header is required.');
}
export function registerPlaceContentRoutes(app:Application,deps:{requireAdmin:RequestHandler;
    getDbConnection:()=>Promise<sql.ConnectionPool|null>;sql:typeof import('mssql');enabled:()=>boolean}) {
    const handler:RequestHandler=async(req,res)=>{
        res.setHeader('Cache-Control','no-store');
        try {
            const actor=verifiedPlaceContentActor(req);
            if(!deps.enabled()) throw new PlaceContentError(503,'WP06_DISABLED','WP06 staging editor is disabled.');
            if(req.method==='PATCH') {
                if((req as any).adminAccount?.mustChangePassword)
                    throw new PlaceContentError(403,'PASSWORD_CHANGE_REQUIRED','Change your password before editing content.');
                requirePlaceContentSameOrigin(req);
                validateContentPatch(req.body);
            }
            validatePlaceId(req.params.placeId);validateSourceScope(req.query.sourceKey);
            const pool=await deps.getDbConnection();
            if(!pool) throw new PlaceContentError(503,'DATABASE_UNAVAILABLE','Staging database unavailable.');
            const service=createPlaceContentService(pool,deps.sql,{enabled:true});
            res.json(req.method==='PATCH'
                ? await service.patch(req.params.placeId,req.query.sourceKey,req.body,actor)
                : await service.read(req.params.placeId,req.query.sourceKey));
        } catch(error) {
            if(error instanceof PlaceContentError || error instanceof PlaceReadError)
                return void res.status(error.status).json({code:error.code,error:error.message});
            return void res.status(500).json({code:'CONTENT_OPERATION_FAILED',error:'Content operation failed. Reload to check the saved revision before retrying.'});
        }
    };
    app.get('/api/admin/places/:placeId/content',deps.requireAdmin,handler);
    app.patch('/api/admin/places/:placeId/content',deps.requireAdmin,handler);
}
