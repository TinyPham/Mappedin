import assert from 'node:assert/strict';
import test from 'node:test';
import type {Application,RequestHandler} from 'express';
import {registerCategoryPlanningRoutes} from './categoryPlanningRoutes';

test('allows preview and apply only for database admins who can change drafts',async()=>{
    const post=new Map<string,RequestHandler>();
    const app={get(){},post(path,_auth,handler){post.set(path,handler);}} as unknown as Application;
    let databaseReads=0;
    registerCategoryPlanningRoutes(app,{
        requireAdmin(_req,_res,next){next();},enabled:()=>true,sql:{} as typeof import('mssql'),
        async getDbConnection(){databaseReads++;return null;}
    });
    for (const [mode,account,code] of [
        ['legacy',null,'WP10_DATABASE_ADMIN_REQUIRED'],
        ['database',{mustChangePassword:true},'PASSWORD_CHANGE_REQUIRED']
    ] as const) {
        for (const step of ['preview','apply']) {
            const output:{status?:number;code?:string}={};
            const req={protocol:'http',query:{},get(name:string){return {origin:'http://test',host:'test'}[name];},
                admin:{role:'admin',sub:'fixture'},adminAuthMode:mode,adminAccount:account};
            const res={setHeader(){},status(value:number){output.status=value;return res;},json(body:{code:string}){output.code=body.code;}};
            await post.get(`/api/admin/category-planning/${step}`)(req as never,res as never,()=>{});
            assert.deepEqual(output,{status:403,code});
        }
    }
    assert.equal(databaseReads,0);
});
