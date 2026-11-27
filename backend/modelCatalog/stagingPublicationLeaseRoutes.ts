import type {Application,Request,RequestHandler,Response} from 'express';
import type sql from 'mssql';
import type {AdminUserRecord} from '../auth/adminUserRepository';
import {requirePlaceContentSameOrigin,verifiedPlaceContentActor} from '../places/placeContentRoutes';
import {ReleaseError,uuid} from '../releases/manifest';
import {stagingTransaction} from '../releases/manifestRepository';
import {assertStagingPublicationSchema} from './stagingPublicationRepository';
import {acquireStagingPublicationLease,assertStagingPublicationLeaseSchema,readStagingPublicationLease,
    renewStagingPublicationLease,validateStagingPublicationLeaseCommand,validateStagingPublicationLeaseRenewal}
    from './stagingPublicationLeaseRepository';

type Dependencies={requireAdmin:RequestHandler;getDbConnection:()=>Promise<sql.ConnectionPool|null>;
    sql:typeof import('mssql');enabled:()=>boolean};
const path='/api/admin/staging-publications/retention-leases';

function verifiedOperator(req:Request) {
    verifiedPlaceContentActor(req);
    const {adminAuthMode,adminAccount}=req as Request&{adminAuthMode?:string;adminAccount?:AdminUserRecord};
    if(adminAuthMode!=='database'||!adminAccount?.isActive||adminAccount.mustChangePassword||
        !Number.isSafeInteger(adminAccount.id)||adminAccount.id<1||adminAccount.id>2147483647)
        throw new ReleaseError(403,'PUBLICATION_LEASE_ADMIN_REQUIRED','An active database admin account is required.');
    return adminAccount.id;
}

export function registerStagingPublicationLeaseRoutes(app:Application,deps:Dependencies) {
    const noStore:RequestHandler=(_req,res,next)=>{res.setHeader('Cache-Control','no-store');next();};
    const run=(write:boolean,operation:(req:Request,res:Response,operator:number)=>Promise<void>):RequestHandler=>
        async(req,res)=>{
            try {
                if(!deps.enabled())
                    throw new ReleaseError(503,'PUBLICATION_LEASE_DISABLED','Staging publication leases are unavailable.');
                if(req.originalUrl.includes('?'))
                    throw new ReleaseError(400,'PUBLICATION_LEASE_INVALID','Query parameters are unsupported.');
                const operator=verifiedOperator(req);
                if(write) requirePlaceContentSameOrigin(req);
                await operation(req,res,operator);
            } catch(error) {
                if(error instanceof ReleaseError||(error&&typeof error==='object'&&'status' in error&&'code' in error)) {
                    const known=error as ReleaseError;
                    res.status(known.status).json({code:known.code,error:known.message});
                } else {
                    res.status(500).json({code:'PUBLICATION_LEASE_FAILED',error:'Staging publication lease request failed.'});
                }
            }
        };
    const work=async <T>(write:boolean,operation:(tx:sql.Transaction)=>Promise<T>)=>{
        const pool=await deps.getDbConnection();
        if(!pool) throw new ReleaseError(503,'DATABASE_UNAVAILABLE','Staging database unavailable.');
        return stagingTransaction(pool,deps.sql,true,async tx=>{
            await assertStagingPublicationSchema(tx);
            await assertStagingPublicationLeaseSchema(tx);
            return operation(tx);
        },write);
    };

    app.post(path,noStore,deps.requireAdmin,run(true,async(req,res,operator)=>{
        const command=validateStagingPublicationLeaseCommand(req.body);
        const result=await work(true,tx=>acquireStagingPublicationLease(tx,deps.sql,command,operator));
        res.status(result.replayed?200:201).json(result);
    }));
    app.get(path+'/:leaseId',noStore,deps.requireAdmin,run(false,async(req,res,operator)=>{
        const leaseId=uuid(req.params.leaseId);
        res.json(await work(false,tx=>readStagingPublicationLease(tx,deps.sql,leaseId,operator)));
    }));
    app.post(path+'/:leaseId/renew',noStore,deps.requireAdmin,run(true,async(req,res,operator)=>{
        const leaseId=uuid(req.params.leaseId);
        const command=validateStagingPublicationLeaseRenewal(req.body);
        res.json(await work(true,tx=>renewStagingPublicationLease(tx,deps.sql,leaseId,command,operator)));
    }));
}
