import express, {type Application} from 'express';
import type sql from 'mssql';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createPortalDatabasePolicy} from './databasePolicy';
import {createPortalV3Repository} from './repository';
import {registerPortalV3Routes} from './routes';
import {openPersistentAssetStore} from '../assets/persistentAssetStore';
import {PortalError} from './model';

type Dependencies = {getDbConnection:()=>Promise<sql.ConnectionPool>;sql:typeof sql;env?:NodeJS.ProcessEnv};

export function registerPublicPortalV3(app:Application,{getDbConnection,sql:types,env=process.env}:Dependencies) {
    if(env.PORTAL_PUBLIC_V3_ENABLED!=='1') return;
    const identity=env.PORTAL_PUBLIC_DEPLOYMENT_ID;
    const policy=createPortalDatabasePolicy(identity,'production');
    const assertDatabase=async(context:sql.ConnectionPool|sql.Transaction)=>{
        const [row]=(await context.request().query(`SELECT DB_NAME() AS db,DB_ID() AS id,
            DB_ID(N'MappedIn3DModels') AS sourceId,DB_ID(N'MappedIn3DModels_STG') AS stagingId`)).recordset;
        if(!await policy.permits(context,row)) throw new PortalError(503,'PUBLIC_DATABASE_MISMATCH','Public content unavailable.');
    };
    let pending:Promise<Application>|undefined;
    async function initialize() {
        const pool=await getDbConnection();
        await assertDatabase(pool);
        let assetObjectStore;
        if(env.PORTAL_PUBLIC_ASSET_ROOT) {
            const marker=await readFile(join(env.PORTAL_PUBLIC_ASSET_ROOT,'.portal-deployment-id'),'utf8');
            if(marker.trim().toLowerCase()!==identity!.toLowerCase()) throw Error('Public asset deployment mismatch');
            assetObjectStore=await openPersistentAssetStore(env.PORTAL_PUBLIC_ASSET_ROOT);
        }
        const repository=createPortalV3Repository({pool,sql:types,site:'default',storeWorkspace:true,assertDatabase,assetObjectStore});
        await repository.status();
        const [schema] = (await pool.request().query(`SELECT CASE WHEN OBJECT_ID(N'dbo.ScopedCampaigns',N'U') IS NOT NULL
            AND COL_LENGTH(N'dbo.ScopedCampaigns',N'PublishedRevision')=4
            AND COL_LENGTH(N'dbo.ScopedCampaigns',N'PublishedJson')=-1 THEN 1 ELSE 0 END AS ready`)).recordset;
        if (!schema?.ready) throw new PortalError(503,'PUBLIC_SCHEMA_REQUIRED','Public content unavailable.');
        const api=express();
        api.disable('x-powered-by');
        registerPortalV3Routes(api,{repository,site:'default',publicReadOnly:true,requireAdmin:(_req,res)=>{res.sendStatus(403);}});
        return api;
    }
    app.use((req,res,next)=>{
        if(!/^\/api\/v1(?:\/|$)/i.test(req.path)) return next();
        res.set('Cache-Control','no-store');
        if(!['GET','HEAD'].includes(req.method)) return void res.status(405).json({code:'PUBLIC_READ_ONLY'});
        pending ??= initialize().catch(error=>{pending=undefined;throw error;});
        void pending.then(api=>api(req,res,()=>res.status(404).json({code:'PUBLIC_ROUTE_NOT_FOUND'})))
            .catch(()=>{if(!res.headersSent) res.status(503).json({code:'PUBLIC_CONTENT_UNAVAILABLE'});});
    });
}
