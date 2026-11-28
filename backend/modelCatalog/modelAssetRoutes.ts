import {json,type Application,type Request,type RequestHandler,type Response} from 'express';
import type sql from 'mssql';
import type {AdminUserRecord} from '../auth/adminUserRepository';
import {portalWriteAuthorizer} from '../auth/portalPermissions';
import {requirePlaceContentSameOrigin,verifiedPlaceContentActor} from '../places/placeContentRoutes';
import {validateAssetReview} from '../assets/assetLibraryImage';
import {ReleaseError,uuid} from '../releases/manifest';
import {stagingTransaction} from '../releases/manifestRepository';
import {bindAssetObjectStore} from '../assets/assetObjectContent';
import type {AssetObjectStore} from '../assets/persistentAssetStore';
import {inspectModelAsset,validateModelUpload} from './modelAssetFile';
import {assertModelAssetSchema,getModelAssetBytes,getModelAssetHistory,listModelAssets,reviewModelAsset,uploadModelAsset}
    from './modelAssetRepository';

export function registerModelAssetRoutes(app:Application,deps:{
    requireAdmin:RequestHandler;getDbConnection:()=>Promise<sql.ConnectionPool|null>;
    sql:typeof import('mssql');enabled:()=>boolean;assetObjectStore?:AssetObjectStore;
}) {
    const path='/api/admin/model-assets';
    const revisionPath=path+'/:assetId/revisions/:revision';
    const guard:RequestHandler=(req,res,next)=>{
        try {
            if(!deps.enabled()) throw new ReleaseError(503,'WP11_MODEL_DISABLED','Model assets only on staging.');
            if(req.originalUrl.includes('?')) throw new ReleaseError(400,'WP11_MODEL_INVALID','Query parameters are unsupported.');
            res.setHeader('Cache-Control','no-store');
            next();
        }catch(error){failure(res,error);}
    };
    const editor=(req:Request)=>{
        requirePlaceContentSameOrigin(req);
        const actor=verifiedPlaceContentActor(req);
        const {adminAuthMode,adminAccount}=req as Request&{adminAuthMode?:string;adminAccount?:AdminUserRecord};
        if(adminAuthMode!=='database'||!adminAccount||adminAccount.mustChangePassword) {
            throw new ReleaseError(403,'WP11_MODEL_ADMIN_REQUIRED','Database admin with active password required.');
        }
        return actor;
    };
    const writeGuard:RequestHandler=(req,res,next)=>{
        try {
            res.locals.modelActor=editor(req);
            next();
        }catch(error){failure(res,error);}
    };
    const work=async <T>(write:boolean,operation:(tx:sql.Transaction)=>Promise<T>)=>{
        const pool=await deps.getDbConnection();
        if(!pool) throw new ReleaseError(503,'DATABASE_UNAVAILABLE','Staging database unavailable.');
        return stagingTransaction(pool,deps.sql,true,async tx=>{
            await assertModelAssetSchema(tx);
            bindAssetObjectStore(tx,deps.assetObjectStore);
            return operation(tx);
        },write);
    };
    const handle=(run:(req:Request,res:Response)=>Promise<void>):RequestHandler=>async(req,res)=>{
        try{await run(req,res);}catch(error){failure(res,error);}
    };
    const parse=json({limit:'12mb',inflate:false});
    const uploadBody:RequestHandler=(req,res,next)=>{
        if(!req.is('application/json')) return void res.status(415).json({code:'WP11_MODEL_INVALID',error:'JSON body required.'});
        parse(req,res,error=>{
            if(!error) return next();
            res.status(error.status===413?413:400).json({code:'WP11_MODEL_INVALID',error:'Invalid model upload JSON.'});
        });
    };
    app.get(path,deps.requireAdmin,guard,handle(async(_req,res)=>{
        res.json(await work(false,tx=>listModelAssets(tx,deps.sql)));
    }));
    app.get(path+'/:assetId',deps.requireAdmin,guard,handle(async(req,res)=>{
        res.json(await work(false,tx=>getModelAssetHistory(tx,deps.sql,uuid(req.params.assetId))));
    }));
    app.get(revisionPath+'/download',deps.requireAdmin,guard,handle(async(req,res)=>{
        const id=uuid(req.params.assetId);
        const revision=revisionNumber(req.params.revision);
        const result=await work(false,tx=>getModelAssetBytes(tx,deps.sql,id,revision));
        res.setHeader('X-Content-Type-Options','nosniff');
        res.setHeader('Cross-Origin-Resource-Policy','same-origin');
        res.setHeader('Content-Security-Policy',"sandbox; default-src 'none'");
        res.setHeader('Content-Type',result.format==='glb'?'model/gltf-binary':'model/gltf+json');
        res.setHeader('Content-Disposition',`attachment; filename="model.${result.format}"`);
        res.send(result.bytes);
    }));
    app.post(path+'/upload',deps.requireAdmin,guard,writeGuard,uploadBody,handle(async(req,res)=>{
        const input=validateModelUpload(req.body);
        portalWriteAuthorizer(req,'models')?.(input.assetId===null?'create':'edit');
        const model=await inspectModelAsset(input.file);
        if(!input.originalFilename.toLowerCase().endsWith(`.${model.format}`)) {
            throw new ReleaseError(400,'WP11_MODEL_INVALID','File extension does not match model format.');
        }
        const {file:_,...metadata}=input;
        res.json(await work(true,tx=>uploadModelAsset(tx,deps.sql,metadata,model,res.locals.modelActor)));
    }));
    app.post(revisionPath+'/review',deps.requireAdmin,guard,writeGuard,handle(async(req,res)=>{
        const input=validateAssetReview(req.body);
        const id=uuid(req.params.assetId);
        const revision=revisionNumber(req.params.revision);
        res.json(await work(true,tx=>reviewModelAsset(tx,deps.sql,id,revision,input,res.locals.modelActor)));
    }));
}

function revisionNumber(value:string) {
    if(!/^[1-9]\d{0,2}$/.test(value)||Number(value)>100) {
        throw new ReleaseError(400,'WP11_MODEL_INVALID','Invalid revision.');
    }
    return Number(value);
}
function failure(res:Response,error:unknown) {
    if(error instanceof ReleaseError||
        (error&&typeof error==='object'&&'status' in error&&'code' in error)) {
        const e=error as ReleaseError;
        return void res.status(e.status).json({code:e.code,error:e.message});
    }
    res.status(500).json({code:'WP11_MODEL_FAILED',error:'Model request failed on staging.'});
}
