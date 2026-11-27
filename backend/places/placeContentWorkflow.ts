import type sql from 'mssql';
import type {Application,RequestHandler} from 'express';
import {hashJson} from '../releases/manifest';
import {PlaceReadError,validatePlaceId,validateSourceScope} from './placeRepository';
import {PlaceContentError,validateContentChanges,validateContentPatch} from './placeContentModel';
import {isProfileObject,validateExtendedContent} from './placeProfileRegistryModel';
import {withPlaceContentTransaction,loadPlaceContentState,writePlaceContentState,preparePlaceContentPatch,
    projectPlaceContentState,type PlaceContentState} from './placeContentRepository';
import {verifiedPlaceContentActor,requirePlaceContentSameOrigin} from './placeContentRoutes';

export type WorkflowContext={revision:number;sourceHash:string;baseHash:string|null;registryRevision:number};
type Decision={action:'keep-draft'|'use-current-source'|'new-value';value?:unknown};
const own=(value:object,key:string)=>Object.prototype.hasOwnProperty.call(value,key);
const invalid=(message:string):never=>{throw new PlaceContentError(400,'INVALID_WORKFLOW_INPUT',message);};
function keys(value:unknown,allowed:string[]):asserts value is Record<string,any> {
    if(!isProfileObject(value)||Object.keys(value).some(key=>!allowed.includes(key)))invalid('Unsupported workflow request fields.');
}
const digest=(value:unknown)=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
function context(value:unknown):WorkflowContext {
    keys(value,['revision','sourceHash','baseHash','registryRevision']);
    if(!Number.isInteger(value.revision)||value.revision<0||value.revision>=2147483647||!digest(value.sourceHash)||
        !(value.baseHash===null||digest(value.baseHash))||!Number.isInteger(value.registryRevision)||value.registryRevision<1)
        invalid('An exact revision, current source hash, saved base hash and registry revision are required.');
    return value as WorkflowContext;
}
const stateContext=(state:PlaceContentState):WorkflowContext=>({revision:state.view.revision,sourceHash:state.view.baseHash,
    baseHash:state.savedBaseHash,registryRevision:state.view.registryRevision});
function assertContext(state:PlaceContentState,expected:unknown) {
    if(hashJson(context(expected))!==hashJson(stateContext(state)))
        throw new PlaceContentError(409,'WORKFLOW_PREVIEW_CHANGED','Source, saved draft or registry changed. Review a new preview.');
}
function actor(value:unknown):asserts value is string {
    if(typeof value!=='string'||!value.trim()||value.length>200)
        throw new PlaceContentError(403,'CONTENT_ACTOR_REQUIRED','A verified admin actor is required.');
}
function flattened(state:PlaceContentState) {
    const overrides:Record<string,unknown>={...state.overrides};
    for(const [locale,fields]of Object.entries(state.extended.locales))
        for(const [field,value]of Object.entries(fields))overrides[`locales.${locale}.${field}`]=value;
    for(const [field,value]of Object.entries(state.extended.custom))overrides[`custom.${field}`]=value;
    return overrides;
}
function decisionsFor(state:PlaceContentState,value:unknown):Record<string,Decision> {
    const fields=Object.keys(flattened(state)).sort();
    if(!isProfileObject(value)||hashJson(Object.keys(value).sort())!==hashJson(fields))
        invalid('Provide exactly one explicit decision for every persisted override path.');
    for(const decision of Object.values(value)) {
        keys(decision,['action','value']);
        if(!['keep-draft','use-current-source','new-value'].includes(decision.action)||
            (decision.action==='new-value'?!own(decision,'value'):own(decision,'value')))
            invalid('Each override requires keep-draft, use-current-source or an explicit typed new-value.');
    }
    return value as Record<string,Decision>;
}
function reconciliation(state:PlaceContentState,value:unknown) {
    const decisions=decisionsFor(state,value),overrides={...state.overrides};
    const extended=structuredClone(state.extended);
    for(const [path,decision]of Object.entries(decisions)) {
        if(decision.action==='keep-draft')continue;
        let target:Record<string,any>,field:string;
        if(path.startsWith('locales.')) {
            const parts=path.split('.');target=extended.locales[parts[1]];field=parts[2];
        } else if(path.startsWith('custom.')) {target=extended.custom;field=path.slice(7);}
        else {target=overrides;field=path;}
        if(decision.action==='use-current-source')delete target[field];
        else {if(target===overrides)validateContentChanges({[field]:decision.value});target[field]=decision.value;}
    }
    for(const [locale,fields]of Object.entries(extended.locales))if(!Object.keys(fields).length)delete extended.locales[locale];
    const proposal={overrides,extended:validateExtendedContent(extended,state.view.registry)};
    const effective=projectPlaceContentState(state,proposal.overrides,proposal.extended);
    const current=stateContext(state);
    return {placeId:state.view.placeId,context:current,decisions,proposal,effective,complete:true as const,
        previewHash:hashJson({operation:'reconcile-v1',placeId:state.view.placeId,sourceArtifactId:state.sourceArtifactId,
            context:current,before:flattened(state),decisions,proposal})};
}
function batchRequest(body:unknown,apply=false) {
    keys(body,apply?['placeIds','changes','extendedChanges','contexts','previewHash']:['placeIds','changes','extendedChanges']);
    if(!Array.isArray(body.placeIds)||body.placeIds.length<1||body.placeIds.length>50)
        invalid('Select between 1 and 50 explicit Place IDs.');
    const placeIds=body.placeIds.map((id:unknown)=>validatePlaceId(id).toLowerCase()).sort();
    if(new Set(placeIds).size!==placeIds.length)invalid('Duplicate Place IDs are not allowed.');
    // Envelope validation runs before SQL; registry-specific validation is per Place.
    validateContentPatch({expectedRevision:0,expectedBaseHash:'0'.repeat(64),expectedRegistryRevision:1,
        ...(own(body,'changes')?{changes:body.changes}:{}),...(own(body,'extendedChanges')?{extendedChanges:body.extendedChanges}:{})});
    return {placeIds,changes:body.changes,extendedChanges:body.extendedChanges};
}
function proposalBody(proposal:{changes?:unknown;extendedChanges?:unknown},state:PlaceContentState) {
    return {expectedRevision:state.view.revision,expectedBaseHash:state.view.baseHash,expectedRegistryRevision:state.view.registryRevision,
        ...(proposal.changes!==undefined?{changes:proposal.changes}:{}),
        ...(proposal.extendedChanges!==undefined?{extendedChanges:proposal.extendedChanges}:{})};
}

export function createPlaceContentWorkflowService(pool:sql.ConnectionPool,types:typeof import('mssql'),options:{enabled:boolean}) {
    function scope(sourceKey:unknown) {
        if(!options.enabled)throw new PlaceContentError(503,'WP06_DISABLED','WP06 staging workflow is disabled.');
        return validateSourceScope(sourceKey);
    }
    const transaction=<T>(work:(tx:sql.Transaction)=>Promise<T>)=>withPlaceContentTransaction(pool,types,work);
    async function previewBatchInTransaction(tx:sql.Transaction,key:string,proposal:ReturnType<typeof batchRequest>) {
        const items:any[]=[],prepared:{state:PlaceContentState;proposal:ReturnType<typeof preparePlaceContentPatch>}[]=[];
        let responseBytes=256; // Envelope, comma separators and preview hash.
        for(const id of proposal.placeIds) {
            try {
                const state=await loadPlaceContentState(tx,types,id,key);
                const change=preparePlaceContentPatch(state,proposalBody(proposal,state));
                const after=projectPlaceContentState(state,change.overrides,change.extended);
                const item:any={placeId:id,context:stateContext(state),before:state.view,after};
                if(after.completeness.missing.length)item.error={code:'PROFILE_INCOMPLETE',message:'Required fields are missing from the proposed profile.'};
                items.push(item);prepared.push({state,proposal:change});
            } catch(error) {
                if(!(error instanceof PlaceContentError||error instanceof PlaceReadError)||error.status>=500)throw error;
                items.push({placeId:id,error:{code:error.code,message:error.message}});
            }
            responseBytes+=Buffer.byteLength(JSON.stringify(items[items.length-1]),'utf8')+1;
            if(responseBytes>8*1024*1024)
                throw new PlaceContentError(413,'PROFILE_BATCH_TOO_LARGE','The full batch preview exceeds 8 MiB. Select fewer Places; no rows were truncated or saved.');
        }
        const complete=items.every(item=>!item.error);
        const previewHash=complete?hashJson({operation:'batch-v1',selection:proposal.placeIds,
            changes:proposal.changes??null,extendedChanges:proposal.extendedChanges??null,
            places:prepared.map(p=>({placeId:p.state.view.placeId,sourceArtifactId:p.state.sourceArtifactId,
                context:stateContext(p.state),before:flattened(p.state),proposal:p.proposal}))}):null;
        return {items,complete,previewHash,prepared};
    }
    return {
        async readReconciliation(placeId:unknown,sourceKey:unknown) {
            const key=scope(sourceKey),id=validatePlaceId(placeId).toLowerCase();
            return transaction(async tx=>{
                const state=await loadPlaceContentState(tx,types,id,key,{allowSourceDrift:true});
                const overrides=flattened(state),currentSource:Record<string,unknown>={...state.view.source};
                for(const path of Object.keys(overrides))if(path.includes('.'))currentSource[path]=null;
                return {placeId:id,currentSource,draft:{...currentSource,...overrides},overriddenFields:Object.keys(overrides).sort(),
                    previousSourceKnown:false,previousSource:null,sourceDrift:state.sourceDrift,context:stateContext(state),
                    registry:state.view.registry,registryRevision:state.view.registryRevision,capabilities:state.view.capabilities};
            });
        },
        async previewReconciliation(placeId:unknown,sourceKey:unknown,body:unknown) {
            const key=scope(sourceKey),id=validatePlaceId(placeId).toLowerCase();keys(body,['decisions','expectedContext']);
            return transaction(async tx=>{
                const state=await loadPlaceContentState(tx,types,id,key,{allowSourceDrift:true});
                if(own(body,'expectedContext'))assertContext(state,body.expectedContext);
                return reconciliation(state,body.decisions);
            });
        },
        async applyReconciliation(placeId:unknown,sourceKey:unknown,body:unknown,verifiedActor:unknown) {
            actor(verifiedActor);const key=scope(sourceKey),id=validatePlaceId(placeId).toLowerCase();
            keys(body,['decisions','expectedContext','previewHash']);
            if(!digest(body.previewHash))invalid('A preview hash is required.');context(body.expectedContext);
            return transaction(async tx=>{
                const state=await loadPlaceContentState(tx,types,id,key,{allowSourceDrift:true});
                assertContext(state,body.expectedContext);
                const preview=reconciliation(state,body.decisions);
                if(preview.previewHash!==body.previewHash)throw new PlaceContentError(409,'WORKFLOW_PREVIEW_CHANGED','The reconciliation proposal changed. Review it again.');
                return writePlaceContentState(tx,types,state,{...preview.proposal,actor:verifiedActor,
                    changes:{workflow:'explicit-reconciliation',decisions:preview.decisions,previewHash:preview.previewHash,
                        previousSourceKnown:false,previousBaseContentHash:state.savedBaseHash},
                    expectedRevision:state.view.revision,expectedBaseHash:state.view.baseHash,
                    expectedRegistryRevision:state.view.registryRevision,allowRebase:true});
            });
        },
        async previewBatch(sourceKey:unknown,body:unknown) {
            const key=scope(sourceKey),proposal=batchRequest(body);
            return transaction(async tx=>{const {prepared,...preview}=await previewBatchInTransaction(tx,key,proposal);return preview;});
        },
        async applyBatch(sourceKey:unknown,body:unknown,verifiedActor:unknown) {
            actor(verifiedActor);const key=scope(sourceKey),proposal=batchRequest(body,true);
            keys(body,['placeIds','changes','extendedChanges','contexts','previewHash']);
            if(!digest(body.previewHash)||!Array.isArray(body.contexts)||body.contexts.length!==proposal.placeIds.length)
                invalid('A preview hash and exactly one expected context per selected Place are required.');
            const contexts=new Map<string,WorkflowContext>();
            for(const item of body.contexts) {
                keys(item,['placeId','revision','sourceHash','baseHash','registryRevision']);
                const id=validatePlaceId(item.placeId).toLowerCase();
                if(contexts.has(id)||!proposal.placeIds.includes(id))invalid('Contexts must match the exact selection.');
                const {placeId,...expected}=item;contexts.set(id,context(expected));
            }
            return transaction(async tx=>{
                const preview=await previewBatchInTransaction(tx,key,proposal);
                if(!preview.complete)throw new PlaceContentError(409,'WORKFLOW_INCOMPLETE','Every selected profile must pass preview before any content is saved.');
                for(const prepared of preview.prepared)assertContext(prepared.state,contexts.get(prepared.state.view.placeId));
                if(preview.previewHash!==body.previewHash)throw new PlaceContentError(409,'WORKFLOW_PREVIEW_CHANGED','The batch proposal changed. Review it again.');
                const items=[];
                for(const {state,proposal:change}of preview.prepared)items.push(await writePlaceContentState(tx,types,state,{...change,
                    actor:verifiedActor,changes:{workflow:'batch',previewHash:preview.previewHash,changes:change.changes},
                    expectedRevision:state.view.revision,expectedBaseHash:state.view.baseHash,expectedRegistryRevision:state.view.registryRevision}));
                return {items,complete:true,appliedCount:items.length};
            });
        }
    };
}

export function registerPlaceContentWorkflowRoutes(app:Application,deps:{requireAdmin:RequestHandler;
    getDbConnection:()=>Promise<sql.ConnectionPool|null>;sql:typeof import('mssql');enabled:()=>boolean}) {
    const handler=(operation:'readReconciliation'|'previewReconciliation'|'applyReconciliation'|'previewBatch'|'applyBatch'):RequestHandler=>async(req,res)=>{
        res.setHeader('Cache-Control','no-store');
        try {
            const verifiedActor=verifiedPlaceContentActor(req);
            if(!deps.enabled())throw new PlaceContentError(503,'WP06_DISABLED','WP06 staging workflow is disabled.');
            if(req.method!=='GET') {
                if((req as any).adminAccount?.mustChangePassword)throw new PlaceContentError(403,'PASSWORD_CHANGE_REQUIRED','Change your password before editing content.');
                requirePlaceContentSameOrigin(req);
            }
            keys(req.query,['sourceKey']);const sourceKey=validateSourceScope(req.query.sourceKey);
            const pool=await deps.getDbConnection();
            if(!pool)throw new PlaceContentError(503,'DATABASE_UNAVAILABLE','Staging database unavailable.');
            const service=createPlaceContentWorkflowService(pool,deps.sql,{enabled:true});
            const result=operation==='readReconciliation'?await service.readReconciliation(req.params.placeId,sourceKey):
                operation==='previewReconciliation'?await service.previewReconciliation(req.params.placeId,sourceKey,req.body):
                operation==='applyReconciliation'?await service.applyReconciliation(req.params.placeId,sourceKey,req.body,verifiedActor):
                operation==='previewBatch'?await service.previewBatch(sourceKey,req.body):await service.applyBatch(sourceKey,req.body,verifiedActor);
            res.json(result);
        }catch(error) {
            if(error instanceof PlaceContentError||error instanceof PlaceReadError)return void res.status(error.status).json({code:error.code,error:error.message});
            return void res.status(500).json({code:'CONTENT_WORKFLOW_FAILED',error:'Workflow failed. Reload current content before retrying.'});
        }
    };
    app.get('/api/admin/places/:placeId/content/reconcile',deps.requireAdmin,handler('readReconciliation'));
    app.post('/api/admin/places/:placeId/content/reconcile/preview',deps.requireAdmin,handler('previewReconciliation'));
    app.post('/api/admin/places/:placeId/content/reconcile/apply',deps.requireAdmin,handler('applyReconciliation'));
    app.post('/api/admin/places/content/batch/preview',deps.requireAdmin,handler('previewBatch'));
    app.post('/api/admin/places/content/batch/apply',deps.requireAdmin,handler('applyBatch'));
}
