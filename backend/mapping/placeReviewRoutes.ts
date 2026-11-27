import type {Application, RequestHandler} from 'express';
import type sql from 'mssql';
import {PlaceReadError} from '../places/placeRepository';
import {PlaceContentError} from '../places/placeContentModel';
import {requirePlaceContentSameOrigin,verifiedPlaceContentActor} from '../places/placeContentRoutes';
import {ReleaseError, uuid, type Release} from '../releases/manifest';
import {loadRelease, stagingTransaction} from '../releases/manifestRepository';
import {assertReleaseReviewContext} from './legacyLinkReview';
import {buildPlaceChangePreview, validatePlaceChangeQuery} from './placeChangePreview';
import {appendPlaceHistory,historyView,legacyHistoryView,previewPlaceHistory,readPlaceHistory,
    validateHistoryLegacyQuery,validateHistoryPreview,validateHistoryQuery} from './placeHistory';
import {applyPlaceCandidate,previewPlaceCandidate,rollbackPlaceCandidate,
    validateCandidateApply,validateCandidatePreview,validateCandidateRollback} from './placeCandidate';

export function registerPlaceReviewRoutes(app:Application, dependencies:{
    requireAdmin:RequestHandler;
    getDbConnection:()=>Promise<sql.ConnectionPool|null>;
    sql:typeof import('mssql');
    enabled:()=>boolean;
}) {
    function register<Input>(
        suffix:string, validate:(input:unknown)=>Input,
        project:(release:Release,input:Input,tx:sql.Transaction,actor:string)=>unknown,
        method:'get'|'post'='get',write=false
    ) {
        app[method]('/api/admin/releases/:releaseId/'+suffix, dependencies.requireAdmin, async(req,res)=>{
            res.setHeader('Cache-Control','no-store');
            try {
                if (!dependencies.enabled()) {
                    throw new ReleaseError(503,'WP08_DISABLED','Place review is available on staging only.');
                }
                let actor='';
                if (method==='post') {
                    requirePlaceContentSameOrigin(req);
                    actor=verifiedPlaceContentActor(req);
                    if ((req as any).adminAccount?.mustChangePassword) {
                        throw new PlaceReadError(403,'PASSWORD_CHANGE_REQUIRED','Change your password before saving a Place review.');
                    }
                }
                const releaseId=uuid(req.params.releaseId);
                const input=validate(method==='get'?req.query:req.body);
                const pool=await dependencies.getDbConnection();
                if (!pool) throw new ReleaseError(503,'DATABASE_UNAVAILABLE','Staging database unavailable.');
                const result=await stagingTransaction(pool,dependencies.sql,true,async tx=>{
                    const release=await loadRelease(tx,dependencies.sql,releaseId);
                    return project(release,input,tx,actor);
                },write);
                res.json(result);
            } catch (error) {
                if (error instanceof ReleaseError || error instanceof PlaceReadError || error instanceof PlaceContentError) {
                    return void res.status(error.status).json({code:error.code,error:error.message});
                }
                return void res.status(500).json({code:'PLACE_REVIEW_FAILED',error:'Unable to review the selected staging release.'});
            }
        });
    }
    register('legacy-link',validateHistoryLegacyQuery,async(release,input,tx)=>{
        assertReleaseReviewContext(release,input);
        const entries=input.historyRevision>0?await readPlaceHistory(tx,dependencies.sql,release):[];
        return legacyHistoryView(release,input,entries);
    });
    register('place-change-preview',validatePlaceChangeQuery,buildPlaceChangePreview);
    register('place-history',validateHistoryQuery,async(release,input,tx)=>{
        assertReleaseReviewContext(release,input);
        return historyView(release,await readPlaceHistory(tx,dependencies.sql,release));
    });
    register('place-history/preview',validateHistoryPreview, (release,input,tx)=>
        previewPlaceHistory(tx,dependencies.sql,release,input),'post');
    register('place-history',input=>validateHistoryPreview(input,true),(release,input,tx,actor)=>
        appendPlaceHistory(tx,dependencies.sql,release,input,actor),'post',true);
    register('place-candidate',validateCandidatePreview,(release,input,tx)=>
        previewPlaceCandidate(tx,dependencies.sql,release,input));
    register('place-candidate',validateCandidateApply,(release,input,tx,actor)=>
        applyPlaceCandidate(tx,dependencies.sql,release,input,actor),'post',true);
    register('place-candidate/rollback',validateCandidateRollback,(release,input,tx,actor)=>
        rollbackPlaceCandidate(tx,dependencies.sql,release,input,actor),'post',true);
}
