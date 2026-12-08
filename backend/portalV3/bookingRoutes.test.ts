import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {registerBookingRoutes} from './bookingRoutes';
import type {BookingIntent} from './booking';
import {missing} from './model';
import {canAccessPortal} from '../auth/portalPermissions';

const intentId='00000000-0000-4000-8000-000000000001';
const session='a'.repeat(64),hash=createHash('sha256').update(session).digest('hex');
const intent:BookingIntent={id:intentId,scope:{siteId:'default',channel:'web',subjectId:hash},serviceId:intentId,actionKey:'reserve',idempotencyKey:intentId,expiresAt:200,createdAt:100,updatedAt:100,status:'pending',fixture:true};
const base='/api/v1/sites/:siteId/channels/:channel/bookings';
const admin='/api/admin/v3/bookings/:channel';
function harness() {
    const routes=new Map<string,Function>();
    const app={get:(path:string,...handlers:Function[])=>routes.set(`GET ${path}`,handlers[handlers.length-1]),post:(path:string,...handlers:Function[])=>routes.set(`POST ${path}`,handlers[handlers.length-1])};
    let writes=0;
    const summaries:Array<[string,number]>=[];
    const repository={list:async()=>({items:[],nextOffset:null}),history:async()=>({items:[]}),
        summary:async(channel:string,clock:Date)=>{summaries.push([channel,clock.getTime()]);return {items:[{status:'expired',total:245}]};},
        fixtureOutcome:async()=>{writes++;return {intent:{id:intentId,status:'confirmed'},duplicate:false};}};
    const publicRepository={startBooking:async(scope)=>{assert.equal(scope.subjectId,hash);return {intent,url:'https://example.test/reserve'};},bookingStatus:async(scope)=>{if(scope.subjectId!==hash||scope.channel!=='web') missing();return intent;}};
    registerBookingRoutes(app as any,{repository:repository as any,requireAdmin:(_req,_res,next)=>next(),site:'default',publicRepository,now:()=>new Date(150)});
    async function invoke(method:string,path:string,overrides:any={}) {
        const headers={host:'localhost',origin:'http://localhost','x-booking-session':session,...overrides.headers};
        const req={method,protocol:'http',params:{siteId:'default',channel:'web',id:intentId,...overrides.params},query:{},body:{},get:(key:string)=>headers[key.toLowerCase()],...overrides.request};
        let status=200,body:any;const cache:string[]=[];
        const res={set:(_key:string,value:string)=>cache.push(value),status:(value:number)=>{status=value;return res;},json:(value:any)=>{body=value;}};
        await routes.get(`${method} ${path}`)(req,res);
        assert.deepEqual(cache,['no-store']);return {status,body};
    }
    return {invoke,summaries,writes:()=>writes};
}

test('booking summary uses the existing view permission and database account checks',async()=>{
    const {invoke,summaries}=harness();
    const request={admin:{role:'admin',sub:'operator'},adminAuthMode:'database',
        adminAccount:{role:'operator',permissions:['bookings:view'],mustChangePassword:false}};
    const query={summary:'true'};
    assert.equal(canAccessPortal('GET','/api/admin/v3/bookings/mobile?summary=true',['bookings:view']),true);
    assert.equal(canAccessPortal('GET','/api/admin/v3/bookings/mobile?summary=true',['dashboard:view']),false);
    assert.equal((await invoke('GET',admin,{request:{query}})).status,403);
    assert.equal((await invoke('GET',admin,{request:{...request,adminAuthMode:'legacy',query}})).status,403);
    assert.equal((await invoke('GET',admin,{request:{...request,query:{summary:'false'}}})).status,400);
    assert.equal((await invoke('GET',admin,{request:{...request,query:{...query,limit:'10'}}})).status,400);
    assert.equal((await invoke('GET',admin,{params:{channel:'all'},request:{...request,query}})).status,400);
    assert.deepEqual(await invoke('GET',admin,{params:{channel:'mobile'},request:{...request,query}}),
        {status:200,body:{items:[{status:'expired',total:245}]}});
    assert.deepEqual(summaries,[['mobile',150]]);
    assert.deepEqual((await invoke('GET',admin,{request:{...request,query:{limit:'10'}}})).body,
        {items:[],nextOffset:null});
});

test('public booking routes bind site, channel and hashed session and omit internal fields',async()=>{
    const {invoke}=harness();
    const body={serviceId:intentId,actionKey:'reserve',idempotencyKey:intentId,releaseId:intentId};
    assert.equal((await invoke('POST',base,{headers:{'x-booking-session':undefined},request:{body}})).status,401);
    assert.equal((await invoke('POST',base,{headers:{origin:'https://foreign.test'},request:{body}})).status,403);
    const response=await invoke('POST',base,{request:{body}});
    assert.equal(response.status,200);assert.equal(response.body.intent.status,'pending');assert.equal('scope' in response.body.intent,false);
    assert.equal((await invoke('GET',base+'/:id',{headers:{'x-booking-session':'b'.repeat(64)}})).status,404);
    assert.equal((await invoke('GET',base+'/:id',{params:{channel:'kiosk'}})).status,404);
    assert.equal((await invoke('GET',base+'/:id',{params:{siteId:'foreign'}})).status,404);
});

test('fixture outcome route requires database admin and same origin and rejects payment fields',async()=>{
    const {invoke,writes}=harness();
    const path=admin+'/:id/fixture-outcome',body={eventId:intentId,scenario:'confirmed',observedAt:130};
    const request={admin:{role:'admin',sub:'fixture-admin'},adminAuthMode:'database',adminAccount:{mustChangePassword:false},body};
    assert.equal((await invoke('POST',path,{request:{body}})).status,403);
    assert.equal((await invoke('POST',path,{request:{...request,adminAuthMode:'legacy'}})).status,403);
    assert.equal((await invoke('POST',path,{request,headers:{origin:'https://foreign.test'}})).status,403);
    assert.equal((await invoke('POST',path,{request:{...request,body:{...body,cardNumber:'123'}}})).status,400);
    assert.equal(writes(),0);
    assert.equal((await invoke('POST',path,{request})).status,200);assert.equal(writes(),1);
});
