import assert from 'node:assert/strict';
import {once} from 'node:events';
import test from 'node:test';
import express from 'express';
import {canAccessPortal} from '../auth/portalPermissions';
import {registerPortalV3Routes} from './routes';

test('the place summary counts the whole inventory and requires places:view',async t=>{
    const uniqueFloors=Array.from({length:8},(_,index)=>({active:true,canNavigate:true,floorLabel:`Tầng ${index+2}`}));
    const all=[
        {active:true,canNavigate:false,floorLabel:'Tầng 1'},
        {active:true,canNavigate:true,floorLabel:'Tầng 1'},
        {active:false,canNavigate:true,floorLabel:'Tầng 1'},
        ...uniqueFloors
    ];
    let reads=0;
    const repository={getPlaces:async()=>{reads++;return all;}} as Parameters<typeof registerPortalV3Routes>[1]['repository'];
    const app=express();
    registerPortalV3Routes(app,{repository,site:'default',requireAdmin(req,res,next) {
        const permissions=req.get('x-test-access')==='places'?['places:view']:['dashboard:view'];
        if(!canAccessPortal(req.method,req.originalUrl,permissions)) {res.sendStatus(403);return;}
        next();
    }});
    const server=app.listen(0,'127.0.0.1');
    t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
    await once(server,'listening');
    const address=server.address();
    assert.ok(address&&typeof address!=='string');
    const path=`http://127.0.0.1:${address.port}/api/admin/v3/places?summary=true`;
    assert.equal((await fetch(path)).status,403);
    assert.equal(reads,0);
    const options={headers:{'x-test-access':'places'}};
    assert.equal((await fetch(path+'&limit=1',options)).status,400);
    assert.equal(reads,0);
    const response=await fetch(path,options);
    assert.equal(response.status,200);
    const {total,active,navigable,floors}=await response.json();
    assert.deepEqual({total,active,navigable},{total:11,active:10,navigable:9});
    assert.deepEqual(floors[0],{label:'Tầng 1',value:2});
    assert.deepEqual(floors.at(-1),{label:'Các tầng còn lại',value:1});
    assert.equal(floors.reduce((sum:number,row:{value:number})=>sum+row.value,0),active);
    assert.equal(reads,1);
});
