import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {createStagingPreviewClient} from '../src/admin/releases/stagingPreviewClient.js';
const require=createRequire(import.meta.url),ts=require('typescript'),mod={exports:{}};
new Function('require','module','exports',ts.transpileModule(readFileSync(new URL('../backend/releases/manifest.ts',import.meta.url),'utf8'),
  {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText)(require,mod,mod.exports);
const api=mod.exports;
const snapshot=()=>({source:[{SourceArtifactId:'source',SourceKey:'legacy-import:v1',IsPublished:true}],
  places:[{PlaceId:'p',LegacyAreaListID:1,MappedinID:'s',FloorID:null,IdentityKind:'legacy_unknown',Lifecycle:'published',VN:'Tên'}],
  information:[],taxonomy:{categories:[],subcategories:[],assignments:[]},floors:{registry:[],translations:[]},
  bindings:{geometry:[{SourceArtifactId:'source',PlaceId:'p',SourceAreaListID:1,SourceMappedinID:'s',FloorId:null,IsCurrent:true,ReleaseState:'published'}],floors:[],occupancy:[]},
  aliases:[],operations:[],providerGenerations:[]});
const profile=()=>({schemaVersion:1,registryRevision:2,registry:{schemaVersion:1,locales:[],fields:[]},
  places:[{placeId:'p',revision:3,extended:{locales:{fr:{name:'Bonjour'}},custom:{capacity:30}}}]});
const make=s=>api.buildRelease({releaseId:'715a93f3-813e-455c-8dfb-dc6039c70386',siteId:'default',label:'WP06 profiles',
  createdAt:'2026-11-17T00:00:00.000Z',createdBy:'test',restoredFromReleaseId:null,snapshot:s});

test('profile releases use schema2; profile values and registry enter content hash without changing source authority',()=>{
  const base=snapshot(),old=make(base),input={...base,placeProfiles:profile()},current=make(input);
  assert.equal(old.manifest.manifestSchemaVersion,1);
  assert.equal(current.manifest.manifestSchemaVersion,2);
  assert.equal(current.manifest.clientCapabilitySet,'staging-content-reader-v2');
  assert.equal(current.manifest.profileVersion,api.hashJson(input.placeProfiles));
  assert.equal(current.manifest.contentVersion,api.hashJson({places:base.places,information:base.information,placeProfiles:input.placeProfiles}));
  assert.equal(current.manifest.sourceAuthorityEpoch,old.manifest.sourceAuthorityEpoch);
  assert.deepEqual(api.verifyRelease(current),current);
  const changed=structuredClone(input);changed.placeProfiles.places[0].extended.custom.capacity=31;
  assert.notEqual(make(changed).manifest.contentVersion,current.manifest.contentVersion);
  assert.equal(current.snapshot.placeProfiles.places[0].extended.custom.capacity,30);
  assert.equal(api.verifyRelease(old).manifest.manifestSchemaVersion,1);
});

test('profile release rejects orphaned or duplicate Place identity and invalid revisions',()=>{
  for(const alter of [p=>p.places[0].placeId='orphan',p=>p.places.push(p.places[0]),
    p=>p.registryRevision=-1,p=>p.places[0].revision=0,p=>p.places[0].extended=null]) {
    const p=profile();alter(p);assert.throws(()=>make({...snapshot(),placeProfiles:p}));
  }
});

test('preview client reads schema1 and schema2 and independently hashes profile content and registry',async()=>{
  let row=make({...snapshot(),placeProfiles:profile()});
  const payload=()=>({...structuredClone(row),channelId:'staging',assignment:{activeReleaseId:row.releaseId,revision:1},
    leaseExpiresAt:new Date(Date.now()+60000).toISOString(),liveContext:{compatible:true,usable:true,publicRuntime:false,
      sourceAuthorityEpoch:row.manifest.sourceAuthorityEpoch,physicalRestrictions:[],safetyEpoch:api.hashJson([])}});
  let current=payload();
  const client=createStagingPreviewClient({fetchActive:async()=>structuredClone(current),hash:async v=>api.hashJson(v)});
  assert.equal((await client.adopt('staging')).status,'adopted');
  assert.equal(client.getState().snapshot.placeProfiles.places[0].extended.locales.fr.name,'Bonjour');
  current.snapshot.placeProfiles.places[0].extended.custom.capacity=99;
  current.manifest.snapshotSha256=api.hashJson(current.snapshot);current.manifestSha256=api.hashJson(current.manifest);
  await assert.rejects(client.adopt('staging'),/content|profile/i);
  row=make(snapshot());current=payload();
  assert.equal((await client.adopt('staging')).status,'adopted');
});
