import type {Application, RequestHandler} from 'express';
import type sql from 'mssql';
import {PlaceReadError,validateSourceScope} from '../places/placeRepository';
import {PlaceContentError} from '../places/placeContentModel';
import {requirePlaceContentSameOrigin,verifiedPlaceContentActor} from '../places/placeContentRoutes';
import {ReleaseError,exactKeys} from '../releases/manifest';
import {stagingTransaction} from '../releases/manifestRepository';
import {applyFloorPlan,previewFloorPlan,readFloorPlan,validateFloorPlanApply,validateFloorPlanPreview} from './floorPlanningRepository';

export function registerFloorPlanningRoutes(app:Application, dependencies:{
    requireAdmin:RequestHandler;
    getDbConnection:()=>Promise<sql.ConnectionPool|null>;
    sql:typeof import('mssql');
    enabled:()=>boolean;
}) {
    const path='/api/admin/floor-planning';
    const handler=(operation:'read'|'preview'|'apply'):RequestHandler=>async(req,res)=>{
        res.setHeader('Cache-Control','no-store');
        try {
            if (!dependencies.enabled()) throw new PlaceReadError(503,'WP09_DISABLED','Floor planning is available on staging only.');
            let work:(tx:sql.Transaction)=>Promise<unknown>;
            if (operation==='read') {
                exactKeys(req.query,['sourceKey']);
                validateSourceScope(req.query.sourceKey);
                work=tx=>readFloorPlan(tx,dependencies.sql);
            } else {
                exactKeys(req.query,[]);
                requirePlaceContentSameOrigin(req);
                const actor=verifiedPlaceContentActor(req);
                if ((req as any).adminAccount?.mustChangePassword) {
                    throw new PlaceReadError(403,'PASSWORD_CHANGE_REQUIRED','Change your password before editing floor planning.');
                }
                if (operation==='preview') {
                    const input=validateFloorPlanPreview(req.body);
                    work=tx=>previewFloorPlan(tx,dependencies.sql,input);
                } else {
                    const input=validateFloorPlanApply(req.body);
                    work=tx=>applyFloorPlan(tx,dependencies.sql,input,actor);
                }
            }
            const pool=await dependencies.getDbConnection();
            if (!pool) throw new PlaceReadError(503,'DATABASE_UNAVAILABLE','Staging database unavailable.');
            res.json(await stagingTransaction(pool,dependencies.sql,true,work,operation==='apply'));
        } catch (error) {
            if (error instanceof PlaceReadError||error instanceof ReleaseError||error instanceof PlaceContentError) {
                return void res.status(error.status).json({code:error.code,error:error.message});
            }
            res.status(500).json({code:'FLOOR_PLANNING_FAILED',error:'Unable to process this staging floor planning request.'});
        }
    };
    app.get(path,dependencies.requireAdmin,handler('read'));
    app.post(path+'/preview',dependencies.requireAdmin,handler('preview'));
    app.post(path+'/apply',dependencies.requireAdmin,handler('apply'));
}
