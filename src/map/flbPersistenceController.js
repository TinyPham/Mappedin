import {getFlbManifestEntry} from './flbModelPolicy.js';

/** @typedef {{uuid: string, url?: string, assetUrl?: string, flbProxySourceUuid?: string}} FlbModelIdentity */
/** @typedef {'hydrate' | 'saved' | 'restore' | 'deleting' | 'deleted' | 'delete-failed'} FlbSnapshotReason */
/**
 * Acknowledged server snapshots, reservations and GPU generations have separate lifetimes.
 * @template {FlbModelIdentity} Model
 * @param {{
 *   manifest: {entries: ReadonlyArray<{flbNo: number, uuid: string | null, assetUrl: string}>},
 *   initialModels?: readonly Model[],
 *   save: (model: Model) => boolean | PromiseLike<boolean>,
 *   deleteModel: (uuid: string) => boolean | PromiseLike<boolean>,
 *   onSnapshot?: (record: Model | null, reason: FlbSnapshotReason, uuid: string) => void,
 *   onError?: (code: 'SAVE_FAILED' | 'DELETE_FAILED', uuid: string) => void,
 * }} options
 */
export function createFlbPersistenceController({manifest,initialModels=[],save,deleteModel,onSnapshot=()=>{},onError=()=>{}}){
 const states=new Map();let revision=0;
 /** @param {Model | null | undefined} m @returns {Model | null} */
 const copy=m=>m?JSON.parse(JSON.stringify(m)):null;
 const stateFor=(uuid,model=null)=>{if(!states.has(uuid))states.set(uuid,{uuid,flbNo:getFlbManifestEntry(model,manifest)?.flbNo,generation:0,version:0,pending:0,queue:Promise.resolve(),confirmed:null,wanted:null,deleting:false,deleted:false});return states.get(uuid);};
 const enqueue=(state,operation)=>{state.pending++;const promise=state.queue.catch(()=>{}).then(operation).finally(()=>state.pending--);state.queue=promise;return promise;};
 const emit=(state,reason)=>onSnapshot(copy(state.confirmed),reason,state.uuid);
 /** @param {readonly Model[]} models @param {{notify?: boolean, token?: number | null}} [options] */
 const hydrate=(models,{notify=true,token=null}={})=>{
  if(token!==null&&token!==revision)return false;
  revision++;
  const present=new Map(models.filter(m=>getFlbManifestEntry(m,manifest)&&!m.flbProxySourceUuid).map(m=>[m.uuid,m]));
  for(const [uuid,model]of present){const state=stateFor(uuid,model);if(state.pending||state.deleting)continue;state.confirmed=copy(model);state.wanted=copy(model);state.deleted=false;state.generation++;if(notify)emit(state,'hydrate');}
  for(const state of states.values())if(!present.has(state.uuid)&&!state.pending&&!state.deleting){state.confirmed=null;state.wanted=null;state.deleted=true;state.generation++;if(notify)emit(state,'deleted');}
  return true;
 };
 hydrate(initialModels,{notify:false});
 return {
  hydrate,
  reconciliationToken:()=>revision,
  /** @param {string} uuid */
  confirmedModel:uuid=>copy(states.get(uuid)?.confirmed),
  /** @param {string} uuid */
  isFlb:uuid=>states.has(uuid),
  /** @param {string} uuid @returns {number} */
  generation:uuid=>states.get(uuid)?.generation||0,
  /** @param {string} uuid */
  canLoad:uuid=>{const s=states.get(uuid);return Boolean(s&&!s.deleted&&!s.deleting&&s.confirmed);},
  /** @returns {Model[]} */
  reservedModels:()=>[...states.values()].filter(s=>!s.deleted&&(s.confirmed||s.wanted)).map(s=>copy(s.wanted||s.confirmed)),
  /** @param {Model} model @returns {Promise<boolean>} */
  async save(model){
   const entry=getFlbManifestEntry(model,manifest);if(!entry||!model.uuid)throw new Error('INVALID_FLB');
   const state=stateFor(model.uuid,model);if(state.deleted||state.deleting)return false;
   if([...states.values()].some(s=>s.uuid!==state.uuid&&!s.deleted&&s.flbNo===entry.flbNo&&(s.confirmed||s.wanted)))throw new Error('DUPLICATE_FLB');
   revision++;
   const snapshot=copy(model),version=++state.version;state.flbNo=entry.flbNo;state.wanted=snapshot;state.generation++;
   return enqueue(state,async()=>{
    let ok=false;try{ok=await save(snapshot)===true;}catch{}
    revision++;
    // Record every acknowledged write, including writes superseded in the UI.
    if(ok)state.confirmed=copy(snapshot);
    if(state.deleting||state.deleted||version!==state.version)return ok;
    state.generation++;
    if(ok){state.wanted=copy(state.confirmed);emit(state,'saved');}
    else{if(state.confirmed)state.wanted=copy(state.confirmed);emit(state,'restore');onError('SAVE_FAILED',state.uuid);}
    return ok;
   });
  },
  /** @param {string} uuid @returns {Promise<boolean>} */
  async delete(uuid){
   const state=states.get(uuid);if(!state||state.deleted)return true;if(state.deleting)return state.queue;
   revision++;state.deleting=true;state.version++;state.generation++;emit(state,'deleting');
   return enqueue(state,async()=>{
    let ok=false;try{ok=await deleteModel(uuid)===true;}catch{}
    revision++;
    state.deleting=false;state.generation++;
    if(ok){state.deleted=true;state.confirmed=null;state.wanted=null;emit(state,'deleted');}
    else{state.deleted=false;if(state.confirmed)state.wanted=copy(state.confirmed);emit(state,'delete-failed');onError('DELETE_FAILED',uuid);}
    return ok;
   });
  }
 };
}
