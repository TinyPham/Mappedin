import test from 'node:test';
import assert from 'node:assert/strict';
import * as repository from './placeContentRepository';
import {PlaceContentError,projectPlaceContent,hashPlaceContent} from './placeContentModel';
import {DEFAULT_PLACE_PROFILE_REGISTRY,PLACE_PROFILE_CAPABILITIES} from './placeProfileRegistryModel';

let api:any={};
try {api=require('./placeContentWorkflow');} catch(error:any) {if(error.code!=='MODULE_NOT_FOUND')throw error;}
const ids=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222'];
const scope='legacy-import:v1',actor='verified-admin';
function fixture(t:any) {
    assert.equal(typeof api.createPlaceContentWorkflowService,'function');
    const registry=structuredClone(DEFAULT_PLACE_PROFILE_REGISTRY);
    registry.fields=[{id:'minutes',label:'Minutes',type:'number',required:false,min:0,max:100},
        {id:'caption',label:'Caption',type:'localizedText',required:false}];
    registry.locales.push({code:'fr',label:'French',aliases:[],fallback:'en',font:'system',direction:'ltr',sdkLocale:null});
    const states=new Map<string,any>();
    for(const placeId of ids) {
        const source=projectPlaceContent({VN:'current source',EN:'English'});
        const state:any={sourceArtifactId:'source',savedBaseHash:hashPlaceContent(source),sourceDrift:false,
            overrides:{VN:'draft',Phone:null},extended:{locales:{fr:{name:'Brouillon'}},custom:{minutes:5,caption:{en:'old',fr:null}}},
            view:{placeId,source,effective:{...source,VN:'draft',Phone:null},baseHash:hashPlaceContent(source),revision:3,
                editable:true,registry,registryRevision:2,capabilities:PLACE_PROFILE_CAPABILITIES}};
        state.view=repository.projectPlaceContentState(state,state.overrides,state.extended);
        states.set(placeId,state);
    }
    const audits:any[]=[],loads:string[]=[];let transactions=0,failAt:string|null=null;
    t.mock.method(repository,'withPlaceContentTransaction',async(_pool:any,_types:any,work:any)=>{
        transactions++;const before=structuredClone(states),n=audits.length;
        try{return await work({});}catch(error){states.clear();for(const [id,state]of before)states.set(id,state);audits.length=n;throw error;}
    });
    t.mock.method(repository,'loadPlaceContentState',async(_tx:any,_types:any,id:string,_source:string,options:any={})=>{
        loads.push(id);const state=states.get(id);
        if(!state)throw new PlaceContentError(404,'PLACE_NOT_FOUND','missing');
        if(state.sourceDrift&&!options.allowSourceDrift)throw new PlaceContentError(409,'SOURCE_CONTENT_DRIFT','drift');
        return structuredClone(state);
    });
    t.mock.method(repository,'writePlaceContentState',async(_tx:any,_types:any,state:any,mutation:any)=>{
        if(state.view.placeId===failAt)throw Error('injected audit failure');
        const next=structuredClone(state);
        assert.equal(mutation.actor,actor);
        assert.equal(mutation.expectedRevision,state.view.revision);
        assert.equal(mutation.expectedBaseHash,state.view.baseHash);
        assert.equal(mutation.expectedRegistryRevision,state.view.registryRevision);
        if(state.sourceDrift)assert.equal(mutation.allowRebase,true);
        next.overrides=mutation.overrides;next.extended=mutation.extended;next.sourceDrift=false;next.savedBaseHash=state.view.baseHash;
        next.view=repository.projectPlaceContentState(next,next.overrides,next.extended,state.view.revision+1);
        states.set(next.view.placeId,next);audits.push(mutation);return next.view;
    });
    return {service:api.createPlaceContentWorkflowService({} as any,{} as any,{enabled:true}),states,audits,loads,
        count:()=>transactions,fail:(id:string)=>{failAt=id;}};
}
const decisions={VN:{action:'keep-draft'},Phone:{action:'use-current-source'},'locales.fr.name':{action:'new-value',value:'Bonjour'},
    'custom.minutes':{action:'new-value',value:12},'custom.caption':{action:'new-value',value:{en:'new',fr:null}}};

test('drift discovery discloses unknown previous source and typed advanced override paths',async t=>{
    const f=fixture(t),state=f.states.get(ids[0]);state.sourceDrift=true;state.savedBaseHash='0'.repeat(64);
    const result=await f.service.readReconciliation(ids[0],scope);
    assert.equal(result.previousSourceKnown,false);assert.equal(result.previousSource,null);assert.equal(result.sourceDrift,true);
    assert.equal(result.context.baseHash,'0'.repeat(64));assert.equal(result.currentSource.VN,'current source');
    assert.equal(result.draft.VN,'draft');assert.equal(result.draft['custom.minutes'],5);
    assert.deepEqual(result.overriddenFields.sort(),Object.keys(decisions).sort());
    assert.deepEqual(result.registry,state.view.registry);assert.deepEqual(f.audits,[]);
});

test('reconciliation preview requires every and only overridden path with explicit typed decisions',async t=>{
    const f=fixture(t);
    for(const value of [{},{VN:{action:'keep-draft'}},{...decisions,FloorID:{action:'keep-draft'}},
        {...decisions,VN:{action:'auto'}},{...decisions,VN:{action:'keep-draft',value:'forged'}},
        {...decisions,'custom.minutes':{action:'new-value',value:'12'}},
        {...decisions,'custom.caption':{action:'new-value',value:{xx:'undeclared'}}}]) {
        await assert.rejects(f.service.previewReconciliation(ids[0],scope,{decisions:value}),(error:any)=>error.status===400);
    }
    const preview=await f.service.previewReconciliation(ids[0],scope,{decisions});
    assert.equal(preview.complete,true);assert.match(preview.previewHash,/^[a-f0-9]{64}$/);
    assert.equal(preview.proposal.overrides.VN,'draft');assert.ok(!Object.prototype.hasOwnProperty.call(preview.proposal.overrides,'Phone'));
    assert.equal(preview.proposal.extended.custom.minutes,12);assert.deepEqual(preview.proposal.extended.custom.caption,{en:'new',fr:null});
    assert.equal(f.audits.length,0);
});

test('explicit reconcile apply rebases same head with audit and rejects changed proposal/source/revision/registry',async t=>{
    const f=fixture(t);f.states.get(ids[0]).sourceDrift=true;f.states.get(ids[0]).savedBaseHash='a'.repeat(64);
    const preview=await f.service.previewReconciliation(ids[0],scope,{decisions});
    const body={decisions,previewHash:preview.previewHash,expectedContext:preview.context};
    for(const field of ['revision','sourceHash','baseHash','registryRevision']) {
        const altered=structuredClone(body);altered.expectedContext[field]=typeof altered.expectedContext[field]==='number'?99:'f'.repeat(64);
        await assert.rejects(f.service.applyReconciliation(ids[0],scope,altered,actor),(error:any)=>error.status===409);
    }
    await assert.rejects(f.service.applyReconciliation(ids[0],scope,{...body,previewHash:'0'.repeat(64)},actor),
        (error:any)=>error.code==='WORKFLOW_PREVIEW_CHANGED');
    const result=await f.service.applyReconciliation(ids[0],scope,body,actor);
    assert.equal(result.revision,4);assert.equal(result.extended.custom.minutes,12);assert.equal(f.audits.length,1);
    assert.equal(f.states.get(ids[0]).savedBaseHash,result.baseHash);
});

test('batch preview reads every selected ID, reports individual errors, and never writes',async t=>{
    const f=fixture(t),missing='33333333-3333-4333-8333-333333333333';f.states.get(ids[1]).sourceDrift=true;
    const result=await f.service.previewBatch(scope,{placeIds:[ids[0],ids[1],missing],changes:{EN:'new'}});
    assert.equal(result.complete,false);assert.equal(result.previewHash,null);assert.equal(result.items.length,3);
    assert.equal(result.items.find((i:any)=>i.placeId===ids[1]).error.code,'SOURCE_CONTENT_DRIFT');
    assert.equal(result.items.find((i:any)=>i.placeId===missing).error.code,'PLACE_NOT_FOUND');
    assert.equal(f.loads.length,3);assert.equal(f.audits.length,0);
});

test('batch selection rejects invalid, duplicate and over-limit requests before reading; requires changes',async t=>{
    const f=fixture(t);
    for(const placeIds of [[],[ids[0],ids[0]],['bad'],Array.from({length:51},(_,i)=>`${String(i+1).padStart(8,'0')}-1111-4111-8111-111111111111`)])
        await assert.rejects(f.service.previewBatch(scope,{placeIds,changes:{EN:'x'}}),(error:any)=>error.status===400);
    await assert.rejects(f.service.previewBatch(scope,{placeIds:ids}),(error:any)=>error.status===400);
    assert.equal(f.loads.length,0);
});

test('batch preview gates missing required data without guessing values',async t=>{
    const f=fixture(t),state=f.states.get(ids[1]);
    state.view.registry.fields.push({id:'required_data',label:'Required',type:'text',required:true});
    const result=await f.service.previewBatch(scope,{placeIds:ids,changes:{EN:'new'}});
    assert.equal(result.complete,false);assert.equal(result.previewHash,null);
    const item=result.items.find((i:any)=>i.placeId===ids[1]);
    assert.equal(item.error.code,'PROFILE_INCOMPLETE');assert.deepEqual(item.after.completeness.missing,['custom.required_data']);
    assert.equal(f.audits.length,0);
});

test('batch apply binds selection/proposal/complete contexts and rolls all heads back on audit failure',async t=>{
    const f=fixture(t),proposal={placeIds:[...ids].reverse(),extendedChanges:{custom:{minutes:20}}};
    const preview=await f.service.previewBatch(scope,proposal);
    assert.equal(preview.complete,true);assert.equal(preview.items[0].after.extended.custom.minutes,20);
    const body={...proposal,previewHash:preview.previewHash,contexts:preview.items.map((i:any)=>({placeId:i.placeId,...i.context}))};
    await assert.rejects(f.service.applyBatch(scope,{...body,contexts:body.contexts.slice(1)},actor),(error:any)=>error.status===400);
    const stale=structuredClone(body);stale.contexts[1].registryRevision=8;
    await assert.rejects(f.service.applyBatch(scope,stale,actor),(error:any)=>error.status===409);
    assert.equal(f.audits.length,0);
    f.fail(ids[1]);const before=structuredClone(f.states);
    await assert.rejects(f.service.applyBatch(scope,body,actor),/audit failure/);
    assert.deepEqual(f.states,before);assert.equal(f.audits.length,0);
});

test('batch apply commits all selected existing heads once and consumes the preview by revision',async t=>{
    const f=fixture(t),proposal={placeIds:ids,changes:{ZH:'中文'}};
    const preview=await f.service.previewBatch(scope,proposal);
    const body={...proposal,previewHash:preview.previewHash,contexts:preview.items.map((i:any)=>({placeId:i.placeId,...i.context}))};
    const result=await f.service.applyBatch(scope,body,actor);
    assert.equal(result.appliedCount,2);assert.equal(result.complete,true);assert.equal(f.audits.length,2);
    assert.ok(result.items.every((i:any)=>i.revision===4&&i.effective.ZH==='中文'));
    await assert.rejects(f.service.applyBatch(scope,body,actor),(error:any)=>error.status===409);
    assert.equal(f.audits.length,2);
});

test('disabled workflows, unverified actors and unknown request fields fail before database work',async t=>{
    const f=fixture(t);
    const disabled=api.createPlaceContentWorkflowService({} as any,{} as any,{enabled:false});
    await assert.rejects(disabled.readReconciliation(ids[0],scope),(error:any)=>error.code==='WP06_DISABLED');
    await assert.rejects(f.service.previewBatch(scope,{placeIds:ids,changes:{EN:'x'},actor:'forged'}),(error:any)=>error.status===400);
    await assert.rejects(f.service.applyBatch(scope,{},''),(error:any)=>error.status===403);
    assert.equal(f.count(),0);
});

test('oversized batch preview rejects the whole response budget without any writes or truncated items',async t=>{
    const f=fixture(t),state=f.states.get(ids[0]);
    state.view.source.InformationVI='x'.repeat(5*1024*1024);
    state.view=repository.projectPlaceContentState(state,state.overrides,state.extended);
    await assert.rejects(f.service.previewBatch(scope,{placeIds:ids,changes:{EN:'new'}}),
        (error:any)=>error.status===413&&error.code==='PROFILE_BATCH_TOO_LARGE');
    assert.equal(f.audits.length,0);
});
