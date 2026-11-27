import type {Application,RequestHandler} from 'express';
import type sql from 'mssql';
import type {AdminUserRecord} from '../auth/adminUserRepository';
import {PlaceContentError} from '../places/placeContentModel';
import {requirePlaceContentSameOrigin,verifiedPlaceContentActor} from '../places/placeContentRoutes';
import {PlaceReadError,validateSourceScope} from '../places/placeRepository';
import {exactKeys,ReleaseError} from '../releases/manifest';
import {stagingTransaction} from '../releases/manifestRepository';
import {applyCategoryPlanning,previewCategoryPlanning,readCategoryPlanning,validateCategoryApply,validateCategoryPreview} from './categoryPlanningRepository';

export function registerCategoryPlanningRoutes(app:Application,deps:{
    requireAdmin:RequestHandler;getDbConnection:()=>Promise<sql.ConnectionPool|null>;
    sql:typeof import('mssql');enabled:()=>boolean;
}) {
    const path='/api/admin/category-planning';
    const handler=(step:'read'|'preview'|'apply'):RequestHandler=>async(req,res)=>{
        res.setHeader('Cache-Control','no-store');
        try {
            if (!deps.enabled()) throw new PlaceReadError(503,'WP10_DISABLED','Category planning is available on staging only.');
            let work:(tx:sql.Transaction)=>Promise<unknown>;
            if (step==='read') {
                exactKeys(req.query,['sourceKey']);
                validateSourceScope(req.query.sourceKey);
                work=tx=>readCategoryPlanning(tx,deps.sql);
            } else {
                exactKeys(req.query,[]);
                requirePlaceContentSameOrigin(req);
                const actor=verifiedPlaceContentActor(req);
                const {adminAccount,adminAuthMode}=req as typeof req&{adminAccount?:AdminUserRecord;adminAuthMode?:string};
                if (adminAuthMode!=='database'||!adminAccount) {
                    throw new PlaceReadError(403,'WP10_DATABASE_ADMIN_REQUIRED','A database admin account is required to edit category drafts.');
                }
                if (adminAccount.mustChangePassword) {
                    throw new PlaceReadError(403,'PASSWORD_CHANGE_REQUIRED','Change your password before editing categories.');
                }
                if (step==='preview') {
                    const input=validateCategoryPreview(req.body);
                    work=tx=>previewCategoryPlanning(tx,deps.sql,input);
                } else {
                    const input=validateCategoryApply(req.body);
                    work=tx=>applyCategoryPlanning(tx,deps.sql,input,actor);
                }
            }
            const pool=await deps.getDbConnection();
            if (!pool) throw new PlaceReadError(503,'DATABASE_UNAVAILABLE','Staging database unavailable.');
            res.json(await stagingTransaction(pool,deps.sql,true,work,step==='apply'));
        } catch (error) {
            if (error instanceof PlaceReadError||error instanceof PlaceContentError||error instanceof ReleaseError) {
                return void res.status(error.status).json({code:error.code,error:error.message});
            }
            res.status(500).json({code:'WP10_FAILED',error:'Unable to process this staging category request.'});
        }
    };
    app.get(path,deps.requireAdmin,handler('read'));
    app.post(path+'/preview',deps.requireAdmin,handler('preview'));
    app.post(path+'/apply',deps.requireAdmin,handler('apply'));
}
