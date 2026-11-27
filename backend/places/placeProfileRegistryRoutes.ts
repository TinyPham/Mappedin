import type {Application,RequestHandler} from 'express';
import type sql from 'mssql';
import {PlaceContentError} from './placeContentModel';
import {withPlaceContentTransaction} from './placeContentRepository';
import {readPlaceProfileRegistry,putPlaceProfileRegistry,validateProfileRegistryPut} from './placeProfileRegistry';
import {verifiedPlaceContentActor,requirePlaceContentSameOrigin} from './placeContentRoutes';

export function registerPlaceProfileRegistryRoutes(app:Application,deps:{requireAdmin:RequestHandler;
    getDbConnection:()=>Promise<sql.ConnectionPool|null>;sql:typeof import('mssql');enabled:()=>boolean}) {
    const handler:RequestHandler=async(req,res)=>{
        res.setHeader('Cache-Control','no-store');
        try {
            const actor=verifiedPlaceContentActor(req);
            if(!deps.enabled())throw new PlaceContentError(503,'WP06_DISABLED','WP06 staging editor is disabled.');
            if(req.method==='PUT') {
                if((req as any).adminAccount?.mustChangePassword)
                    throw new PlaceContentError(403,'PASSWORD_CHANGE_REQUIRED','Change your password before editing the registry.');
                requirePlaceContentSameOrigin(req);validateProfileRegistryPut(req.body);
            }
            const pool=await deps.getDbConnection();
            if(!pool)throw new PlaceContentError(503,'DATABASE_UNAVAILABLE','Staging database unavailable.');
            res.json(await withPlaceContentTransaction(pool,deps.sql,tx=>req.method==='PUT'
                ?putPlaceProfileRegistry(tx,deps.sql,req.body,actor):readPlaceProfileRegistry(tx,deps.sql)));
        }catch(error){
            if(error instanceof PlaceContentError)return void res.status(error.status).json({code:error.code,error:error.message});
            return void res.status(500).json({code:'PROFILE_OPERATION_FAILED',error:'Profile registry operation failed. Reload to check the current revision.'});
        }
    };
    app.get('/api/admin/place-profile-registry',deps.requireAdmin,handler);
    app.put('/api/admin/place-profile-registry',deps.requireAdmin,handler);
}
