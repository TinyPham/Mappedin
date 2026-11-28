import test from 'node:test';
import assert from 'node:assert/strict';
import {buildRelease,hashJson,verifyRelease,type Snapshot} from '../releases/manifest';
import {createReleaseService} from '../releases/releaseService';

const base='2c846cd5-2b47-4259-ac46-75963ea0922e';
const candidate='4d2df6c3-7104-4e76-8c31-3160e1d60cce';
const recovery='6aee8656-b482-4028-97c8-ae51dab8e15f';
const source='14dfa1ba-af4a-4241-9631-b3060cfde87f';
const snapshot:Snapshot={source:[{SourceArtifactId:source,SourceKey:'legacy-import:v1',IsPublished:true}],
  places:[],information:[],taxonomy:{assignments:[],categories:[],subcategories:[]},
  floors:{registry:[],translations:[]},bindings:{geometry:[],floors:[],occupancy:[]},aliases:[],
  operations:[],providerGenerations:[]};
const input={releaseId:candidate,siteId:'default',label:'Candidate',createdAt:'2026-11-19T00:00:00.000Z',
  createdBy:'fixture',restoredFromReleaseId:null,snapshot};
const wp08Candidate={operation:'apply' as const,baseReleaseId:base,baseManifestSha256:'a'.repeat(64),historyRevision:1};

test('WP08 marker is sealed into the manifest and survives its persisted verification',()=>{
  const row=buildRelease({...input,wp08Candidate} as any);
  assert.deepEqual((row.manifest as any).wp08Candidate,wp08Candidate);
  assert.notEqual(row.manifestSha256,buildRelease(input).manifestSha256);
  assert.deepEqual(verifyRelease(JSON.parse(JSON.stringify(row))),row);
  const discarded=structuredClone(row);
  delete (discarded.manifest as any).wp08Candidate;
  assert.throws(()=>verifyRelease(discarded),{code:'RELEASE_INTEGRITY'});
  assert.equal(row.manifestSha256,hashJson(row.manifest));
});

test('WP08 rollback marker binds the original base and the applied candidate separately',()=>{
  const marker={...wp08Candidate,operation:'rollback',appliedReleaseId:candidate};
  const row=buildRelease({...input,releaseId:recovery,restoredFromReleaseId:base,wp08Candidate:marker} as any);
  assert.deepEqual((row.manifest as any).wp08Candidate,marker);
  assert.equal(verifyRelease(row).restoredFromReleaseId,base);
  assert.throws(()=>buildRelease({...input,wp08Candidate:marker} as any),{code:'INVALID_WP08_CANDIDATE'});
});

test('WP05 rejects assigning a WP08 candidate before reading or changing the channel',async()=>{
  const row=buildRelease({...input,wp08Candidate});
  let rollbacks=0;
  const tx={begin:async()=>{},commit:async()=>assert.fail('unexpected commit'),rollback:async()=>{rollbacks++;},
    request(){return {input(){return this;},query:async(statement:string)=>{
      if(statement.includes('DB_NAME')) return {recordset:[{db:'MappedIn3DModels_STG',id:13,sourceId:5}]};
      if(statement.includes('sp_getapplock')) return {recordset:[{lockStatus:0}]};
      if(statement.includes('FROM dbo.MapReleaseRequests')) return {recordset:[]};
      if(statement.includes('FROM dbo.MapReleases')) return {recordset:[{
        ReleaseId:row.releaseId,SiteId:row.siteId,Label:row.label,CreatedBy:row.createdBy,RestoredFromReleaseId:null,
        ManifestJson:JSON.stringify(row.manifest),ManifestSha256:row.manifestSha256,SnapshotJson:JSON.stringify(row.snapshot)
      }]};
      return assert.fail('candidate should be rejected before channel access');
    }};}};
  const service=createReleaseService({transaction:()=>tx} as any,{ISOLATION_LEVEL:{SERIALIZABLE:4}} as any,{enabled:true});
  const request={siteId:'default',channelId:'staging',expectedRevision:0,expectedActiveReleaseId:null,
    idempotencyKey:source,reason:'test'};
  for(const kind of ['publish','rollback'] as const) {
    await assert.rejects(service.activate(row.releaseId,request,'fixture',kind),{code:'WP08_REVIEW_CANDIDATE_ONLY'});
  }
  assert.equal(rollbacks,2);
});
