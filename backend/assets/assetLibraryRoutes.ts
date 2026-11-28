import {json,type Application,type Request,type RequestHandler,type Response} from 'express';
import type sql from 'mssql';
import type {AdminUserRecord} from '../auth/adminUserRepository';
import {PortalWritePermissionError,portalWriteAuthorizer} from '../auth/portalPermissions';
import {PlaceContentError} from '../places/placeContentModel';
import {requirePlaceContentSameOrigin,verifiedPlaceContentActor} from '../places/placeContentRoutes';
import {PlaceReadError} from '../places/placeRepository';
import {ReleaseError} from '../releases/manifest';
import {stagingTransaction} from '../releases/manifestRepository';
import {bindAssetObjectStore} from './assetObjectContent';
import type {AssetObjectStore} from './persistentAssetStore';
import {prepareAssetImage,validateAssetDerivation,validateAssetId,validateAssetList,validateAssetReview,
    validateAssetRevision,validateAssetUpload} from './assetLibraryImage';
import {assertAssetLibrarySchema,getAssetHistory,getAssetLineage,getAssetPreview,listAssetLibrary,reviewAssetRevision,
    saveAssetDerivation,saveAssetUpload} from './assetLibraryRepository';

type RequestWithAdmin=Request&{adminAccount?:AdminUserRecord;adminAuthMode?:string};

function respondError(res:Response,error:unknown) {
    if(error instanceof PlaceReadError||error instanceof PlaceContentError||error instanceof ReleaseError||
        error instanceof PortalWritePermissionError) {
        return void res.status(error.status).json({code:error.code,error:error.message});
    }
    res.status(500).json({code:'WP11_FAILED',error:'Không thể xử lý yêu cầu tài nguyên trên staging.'});
}

function forbidQuery(req:Request) {
    if(Object.keys(req.query).length) throw new PlaceReadError(400,'WP11_INVALID_INPUT','Đường dẫn này không nhận tham số truy vấn.');
}

export function registerAssetLibraryRoutes(app:Application,deps:{
    requireAdmin:RequestHandler;getDbConnection:()=>Promise<sql.ConnectionPool|null>;
    sql:typeof import('mssql');enabled:()=>boolean;assetObjectStore?:AssetObjectStore;
}) {
    const path='/api/admin/asset-library';
    const revisionPath=path+'/:assetId/revisions/:revision';
    const noStore:RequestHandler=(_req,res,next)=>{res.setHeader('Cache-Control','no-store');next();};
    const ensureEnabled=()=>{
        if(!deps.enabled()) throw new PlaceReadError(503,'WP11_DISABLED','Thư viện tài nguyên chỉ khả dụng trên staging.');
    };
    const writeGuard:RequestHandler=(req,res,next)=>{
        try{
            ensureEnabled();
            forbidQuery(req);
            requirePlaceContentSameOrigin(req);
            const actor=verifiedPlaceContentActor(req);
            const {adminAccount,adminAuthMode}=req as RequestWithAdmin;
            if(adminAuthMode!=='database'||!adminAccount){
                throw new PlaceReadError(403,'WP11_DATABASE_ADMIN_REQUIRED','Cần tài khoản admin trong database để quản lý tài nguyên.');
            }
            if(adminAccount.mustChangePassword) throw new PlaceReadError(403,'PASSWORD_CHANGE_REQUIRED','Đổi mật khẩu trước khi quản lý tài nguyên.');
            res.locals.assetActor=actor;
            next();
        }catch(error){respondError(res,error);}
    };
    const parseUpload=json({limit:'7mb',inflate:false});
    const uploadBody:RequestHandler=(req,res,next)=>{
        if(!req.is('application/json')) {
            res.status(415).json({code:'WP11_INVALID_INPUT',error:'Cần yêu cầu JSON chứa ảnh.'});
            return;
        }
        parseUpload(req,res,error=>{
            if(!error) return next();
            const status=error.status===413?413:error.status===415?415:400;
            res.status(status).json({code:status===413?'WP11_INVALID_IMAGE':'WP11_INVALID_INPUT',
                error:status===413?'Ảnh tải lên vượt giới hạn.':'Không đọc được yêu cầu tải ảnh.'});
        });
    };

    const transaction=async <T>(work:(tx:sql.Transaction)=>Promise<T>,write=false)=>{
        ensureEnabled();
        const pool=await deps.getDbConnection();
        if(!pool) throw new PlaceReadError(503,'DATABASE_UNAVAILABLE','Không kết nối được database staging.');
        return stagingTransaction(pool,deps.sql,true,async tx=>{
            await assertAssetLibrarySchema(tx);
            bindAssetObjectStore(tx,deps.assetObjectStore);
            return work(tx);
        },write);
    };
    const handle=(work:(req:Request,res:Response)=>Promise<void>):RequestHandler=>async(req,res)=>{
        try{await work(req,res);}catch(error){respondError(res,error);}
    };

    app.get(path,noStore,deps.requireAdmin,handle(async(req,res)=>{
        const pagination=validateAssetList(req.query);
        res.json(await transaction(tx=>listAssetLibrary(tx,deps.sql,pagination)));
    }));
    app.get(path+'/:assetId',noStore,deps.requireAdmin,handle(async(req,res)=>{
        forbidQuery(req);
        const assetId=validateAssetId(req.params.assetId);
        res.json(await transaction(tx=>getAssetHistory(tx,deps.sql,assetId)));
    }));
    app.get(revisionPath+'/preview',noStore,deps.requireAdmin,handle(async(req,res)=>{
        forbidQuery(req);
        const assetId=validateAssetId(req.params.assetId);
        const revision=validateAssetRevision(req.params.revision);
        const {bytes,mimeType}=await transaction(tx=>getAssetPreview(tx,deps.sql,assetId,revision));
        res.setHeader('Content-Type',mimeType);
        res.setHeader('X-Content-Type-Options','nosniff');
        res.setHeader('Cross-Origin-Resource-Policy','same-origin');
        res.setHeader('Content-Security-Policy',"sandbox; default-src 'none'");
        res.setHeader('Content-Disposition',`inline; filename="asset.${mimeType.split('/')[1]}"`);
        res.send(bytes);
    }));
    app.get(revisionPath+'/lineage',noStore,deps.requireAdmin,handle(async(req,res)=>{
        forbidQuery(req);
        const assetId=validateAssetId(req.params.assetId);
        const revision=validateAssetRevision(req.params.revision);
        res.setHeader('Cross-Origin-Resource-Policy','same-origin');
        res.json(await transaction(tx=>getAssetLineage(tx,deps.sql,assetId,revision)));
    }));
    app.post(path+'/upload',noStore,deps.requireAdmin,writeGuard,uploadBody,handle(async(req,res)=>{
        const input=validateAssetUpload(req.body);
        portalWriteAuthorizer(req,'assets')?.(input.assetId===null?'create':'edit');
        const image=await prepareAssetImage(input.image);
        res.json(await transaction(tx=>saveAssetUpload(tx,deps.sql,input,image,res.locals.assetActor),true));
    }));
    app.post(revisionPath+'/review',noStore,deps.requireAdmin,writeGuard,handle(async(req,res)=>{
        const assetId=validateAssetId(req.params.assetId);
        const revision=validateAssetRevision(req.params.revision);
        const input=validateAssetReview(req.body);
        res.json(await transaction(tx=>reviewAssetRevision(tx,deps.sql,assetId,revision,input,res.locals.assetActor),true));
    }));
    app.post(revisionPath+'/derive-thumbnail',noStore,deps.requireAdmin,writeGuard,handle(async(req,res)=>{
        if(!req.is('application/json')) {
            throw new PlaceReadError(415,'WP11_INVALID_INPUT','Cần yêu cầu JSON để tạo ảnh thu nhỏ.');
        }
        const assetId=validateAssetId(req.params.assetId);
        const revision=validateAssetRevision(req.params.revision);
        const input=validateAssetDerivation(req.body);
        res.json(await transaction(tx=>saveAssetDerivation(tx,deps.sql,assetId,revision,input,res.locals.assetActor),true));
    }));
}
