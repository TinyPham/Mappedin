import type {Application,RequestHandler} from 'express';
import type sql from 'mssql';
import {ReleaseError} from './manifest';
import {createReleaseService} from './releaseService';
import {drainReleaseOutbox} from './outboxWorker';
import {registerPlaceReviewRoutes} from '../mapping/placeReviewRoutes';

export function registerReleaseRoutes(app:Application,dependencies:{requireAdmin:RequestHandler;
    getDbConnection:()=>Promise<sql.ConnectionPool|null>;sql:typeof import('mssql');enabled:()=>boolean}) {
    const handler=(work:(service:ReturnType<typeof createReleaseService>,req:any)=>Promise<any>):RequestHandler=>async(req,res)=>{
        res.setHeader('Cache-Control','no-store');
        try {
            if(!dependencies.enabled()) throw new ReleaseError(503,'WP05_DISABLED','WP05 staging control plane is disabled.');
            // Cookie auth is SameSite=strict. Also reject cross-site mutation requests
            // independently of the broad development CORS policy on legacy endpoints.
            if(req.method!=='GET') {
                if(req.get('sec-fetch-site')==='cross-site') throw new ReleaseError(403,'SAME_ORIGIN_REQUIRED','Same-origin request required.');
                const origin=req.get('origin');
                if(origin) {
                    let host:string;try {host=new URL(origin).host;} catch {throw new ReleaseError(403,'SAME_ORIGIN_REQUIRED','Invalid origin.');}
                    if(host!==req.get('host')) throw new ReleaseError(403,'SAME_ORIGIN_REQUIRED','Same-origin request required.');
                }
            }
            const db=await dependencies.getDbConnection();
            if(!db) throw new ReleaseError(503,'DATABASE_UNAVAILABLE','Staging database unavailable.');
            res.json(await work(createReleaseService(db,dependencies.sql,{enabled:true}),req));
        } catch(error) {
            if(error instanceof ReleaseError) return void res.status(error.status).json({code:error.code,error:error.message});
            return void res.status(500).json({code:'RELEASE_OPERATION_FAILED',error:'Release operation failed. Retry the same request to resolve an uncertain result.'});
        }
    };
    const actor=(req:any)=>req.admin?.sub;
    app.get('/api/admin/releases',dependencies.requireAdmin,handler((service,req)=>service.list(req.query)));
    // Register this before /:id to avoid treating "active" as a release UUID.
    app.get('/api/admin/releases/active',dependencies.requireAdmin,handler((service,req)=>service.readActive(req.query)));
    registerPlaceReviewRoutes(app,dependencies);
    app.get('/api/admin/releases/:id',dependencies.requireAdmin,handler((service,req)=>service.read(req.params.id,req.query)));
    app.post('/api/admin/releases',dependencies.requireAdmin,handler((service,req)=>service.createCandidate(req.body,actor(req))));
    app.post('/api/admin/releases/:id/publish',dependencies.requireAdmin,handler((service,req)=>service.activate(req.params.id,req.body,actor(req),'publish')));
    app.post('/api/admin/releases/:id/rollback',dependencies.requireAdmin,handler((service,req)=>service.activate(req.params.id,req.body,actor(req),'rollback')));
}

export function startReleaseOutbox(dependencies:{getDbConnection:()=>Promise<sql.ConnectionPool|null>;
    sql:typeof import('mssql');enabled:()=>boolean}) {
    let busy=false;
    let active: Promise<void>;
    const timer=setInterval(()=>{
        if(busy||!dependencies.enabled()) return;
        busy=true;
        active=(async()=>{
            try {
                const db=await dependencies.getDbConnection();
                if(db) await drainReleaseOutbox(db,dependencies.sql,{enabled:true});
            } catch {console.error('[WP05] staging outbox attempt failed; durable events retained for retry');}
            finally {busy=false;}
        })();
    },5000);
    timer.unref();
    return async()=>{clearInterval(timer);await active;};
}
