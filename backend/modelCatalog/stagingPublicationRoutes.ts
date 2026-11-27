import {type Application,type Request,type RequestHandler,type Response} from 'express';
import type sql from 'mssql';
import type {AdminUserRecord} from '../auth/adminUserRepository';
import {requirePlaceContentSameOrigin,verifiedPlaceContentActor} from '../places/placeContentRoutes';
import {ReleaseError,uuid} from '../releases/manifest';
import {stagingTransaction} from '../releases/manifestRepository';
import {bindAssetObjectStore} from '../assets/assetObjectContent';
import type {AssetObjectStore} from '../assets/persistentAssetStore';
import {assertModelAssetSchema} from './modelAssetRepository';
import {assertModelTemplatesSchema} from './modelTemplatesRepository';
import {previewPublishedAssetRetention} from './assetRetentionPreview';
import {applyStagingPublication,assertStagingPublicationSchema,previewStagingPublication,
    readPublishedAsset,readPublishedRuntime,readPublishedTemplate,readStagingPublicationVersion,readStagingPublications,
    validatePublicationApply,validatePublicationCommand}
    from './stagingPublicationRepository';

function failure(res:Response,error:unknown) {
    if(error instanceof ReleaseError||
        (error&&typeof error==='object'&&'status' in error&&'code' in error)) {
        const known=error as ReleaseError;
        return void res.status(known.status).json({code:known.code,error:known.message});
    }
    res.status(500).json({code:'PUBLICATION_FAILED',error:'Staging publication request failed.'});
}

export function registerStagingPublicationRoutes(app:Application,deps:{
    requireAdmin:RequestHandler;getDbConnection:()=>Promise<sql.ConnectionPool|null>;
    sql:typeof import('mssql');enabled:()=>boolean;assetObjectStore?:AssetObjectStore;
}) {
    const path='/api/admin/staging-publications';
    const guarded:RequestHandler=(req,res,next)=>{
        try {
            if(!deps.enabled()) throw new ReleaseError(503,'PUBLICATION_DISABLED','Staging publications are unavailable.');
            if(req.originalUrl.includes('?')) throw new ReleaseError(400,'PUBLICATION_INVALID','Query parameters are unsupported.');
            res.setHeader('Cache-Control','no-store');
            next();
        } catch(error) {failure(res,error);}
    };
    const editor=(req:Request)=>{
        requirePlaceContentSameOrigin(req);
        const actor=verifiedPlaceContentActor(req);
        const {adminAuthMode,adminAccount}=req as Request&{adminAuthMode?:string;adminAccount?:AdminUserRecord};
        if(adminAuthMode!=='database'||!adminAccount||adminAccount.mustChangePassword)
            throw new ReleaseError(403,'PUBLICATION_ADMIN_REQUIRED','An active database admin account is required.');
        return actor;
    };
    const run=(operation:(req:Request,res:Response)=>Promise<void>):RequestHandler=>async(req,res)=>{
        try {await operation(req,res);} catch(error) {failure(res,error);}
    };
    const work=async <T>(write:boolean,operation:(tx:sql.Transaction)=>Promise<T>)=>{
        const pool=await deps.getDbConnection();
        if(!pool) throw new ReleaseError(503,'DATABASE_UNAVAILABLE','Staging database unavailable.');
        return stagingTransaction(pool,deps.sql,true,async tx=>{
            await assertStagingPublicationSchema(tx);
            await assertModelAssetSchema(tx);
            await assertModelTemplatesSchema(tx);
            bindAssetObjectStore(tx,deps.assetObjectStore);
            return operation(tx);
        },write);
    };
    app.get(path,deps.requireAdmin,guarded,run(async(_req,res)=>{
        res.json(await work(false,tx=>readStagingPublications(tx,deps.sql)));
    }));
    app.get(path+'/asset-retention-preview',deps.requireAdmin,guarded,run(async(_req,res)=>{
        res.json(await work(false,tx=>previewPublishedAssetRetention(tx,deps.sql)));
    }));
    app.post(path+'/preview',deps.requireAdmin,guarded,run(async(req,res)=>{
        editor(req);
        const command=validatePublicationCommand(req.body);
        res.json(await work(false,tx=>previewStagingPublication(tx,deps.sql,command)));
    }));
    app.post(path+'/apply',deps.requireAdmin,guarded,run(async(req,res)=>{
        const actor=editor(req);
        const command=validatePublicationApply(req.body);
        res.json(await work(true,tx=>applyStagingPublication(tx,deps.sql,command,actor)));
    }));
    app.get(path+'/versions/:publicationRevision',deps.requireAdmin,guarded,run(async(req,res)=>{
        if(!/^[1-9]\d{0,6}$/.test(req.params.publicationRevision)||
            Number(req.params.publicationRevision)>1000000)
            throw new ReleaseError(400,'PUBLICATION_INVALID','Invalid publication revision.');
        res.json(await work(false,tx=>readStagingPublicationVersion(tx,deps.sql,
            Number(req.params.publicationRevision))));
    }));
    app.get(path+'/versions/:publicationRevision/runtime',deps.requireAdmin,guarded,run(async(req,res)=>{
        if(!/^[1-9]\d{0,6}$/.test(req.params.publicationRevision)||
            Number(req.params.publicationRevision)>1000000)
            throw new ReleaseError(400,'PUBLICATION_INVALID','Invalid publication revision.');
        res.json(await work(false,tx=>readPublishedRuntime(tx,deps.sql,
            Number(req.params.publicationRevision))));
    }));
    app.get(path+'/versions/:publicationRevision/templates/:templateId',deps.requireAdmin,guarded,run(async(req,res)=>{
        const revision=req.params.publicationRevision;
        if(!/^[1-9]\d{0,6}$/.test(revision)||Number(revision)>1000000)
            throw new ReleaseError(400,'PUBLICATION_INVALID','Invalid publication revision.');
        const templateId=uuid(req.params.templateId);
        res.json(await work(false,tx=>readPublishedTemplate(tx,deps.sql,Number(revision),templateId)));
    }));
    app.get(path+'/versions/:publicationRevision/assets/:assetId/revisions/:assetRevision/download',
        deps.requireAdmin,guarded,run(async(req,res)=>{
            const parseNumber=(value:string,max:number)=>{
                if(!/^[1-9]\d{0,6}$/.test(value)||Number(value)>max)
                    throw new ReleaseError(400,'PUBLICATION_INVALID','Invalid revision number.');
                return Number(value);
            };
            const result=await work(false,tx=>readPublishedAsset(tx,deps.sql,
                parseNumber(req.params.publicationRevision,1000000),uuid(req.params.assetId),
                parseNumber(req.params.assetRevision,100)));
            res.setHeader('X-Content-Type-Options','nosniff');
            res.setHeader('Cross-Origin-Resource-Policy','same-origin');
            res.setHeader('Content-Security-Policy',"sandbox; default-src 'none'");
            res.setHeader('Content-Type',result.format==='glb'?'model/gltf-binary':'model/gltf+json');
            res.setHeader('Content-Disposition',`attachment; filename="model.${result.format}"`);
            res.send(result.bytes);
        }));
}
