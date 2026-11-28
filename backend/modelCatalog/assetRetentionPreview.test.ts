import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import type {Application,RequestHandler} from 'express';
import sql from 'mssql';
import {hashJson} from '../releases/manifest';
import {emptyRuntimeConfigData} from '../runtimeConfig/runtimeConfigDraft';
import {registerStagingPublicationRoutes} from './stagingPublicationRoutes';

const route='/api/admin/staging-publications/asset-retention-preview';
const modelId='11111111-1111-4111-8111-111111111111';
const templateId='22222222-2222-4222-8222-222222222222';
const imageId='33333333-3333-4333-8333-333333333333';
const parentId='44444444-4444-4444-8444-444444444444';
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const modelBytes=Buffer.from('verified model data');
const modelBytes2=Buffer.from('second verified model revision');
const imageBytes=Buffer.from('verified thumbnail data');
const parentBytes=Buffer.from('verified source image');
const model={assetId:modelId,revision:1,sha256:digest(modelBytes),format:'glb' as const,sizeBytes:modelBytes.length};
const model2={assetId:modelId,revision:2,sha256:digest(modelBytes2)};
const thumbnail={assetId:imageId,revision:1,sha256:digest(imageBytes)};
const parent={assetId:parentId,revision:1,sha256:digest(parentBytes)};
const runtime=emptyRuntimeConfigData();
const runtimeRef={draftRevision:0,dataSha256:hashJson(runtime),data:runtime};
const templateFields={name:'Cart',group:'Ground equipment',subCategoryIds:[],unit:'m',upAxis:'Y',
    defaultScale:[1,1,1],legacyAvailableModelsId:null,thumbnail,modelAsset:{assetId:modelId,
        revision:1,sha256:model.sha256}};
const templateCandidate={...templateFields,templateId,version:1,note:'Created',restoredFromVersion:null};
const templateSha256=hashJson(templateCandidate);
const templateRef={templateId,version:1,templateSha256,
    modelAsset:{assetId:modelId,revision:1,sha256:model.sha256}};

type Row=Record<string,any>;
function fixture({database='MappedIn3DModels_STG',enabled=true,count=3,leaseSchema=true,v3Schema=false}={}) {
    const versions:Row[]=[];
    for(let revision=1;revision<=count;revision++) {
        const manifest=revision===1?{schemaVersion:1,assets:[model],runtime:runtimeRef}:
            {schemaVersion:1,assets:[model],templates:[templateRef],runtime:runtimeRef};
        versions.push({Revision:revision,ExpectedRevision:revision-1,RestoreRevision:null,
            ManifestJson:JSON.stringify(manifest),ManifestSha256:hashJson(manifest)});
    }
    const readyModelRow:Row={...model,label:'Cart',originalFilename:'cart.glb',licenseNote:'licensed',
        reportJson:JSON.stringify({status:'checked'}),decision:'approve',note:null,actor:'admin',
        createdAt:new Date(),reviewedAt:new Date(),uploadedBy:'admin'};
    const modelRows:Row[]=[readyModelRow,
        {...readyModelRow,revision:2,sha256:digest(modelBytes2),sizeBytes:modelBytes2.length,decision:null}];
    const imageRows:Row[]=[
        {...thumbnail,kind:'thumbnail',mimeType:'image/png',sizeBytes:imageBytes.length,decision:'approve',
            parentAssetId:parentId,parentRevision:1,parentSha256:parent.sha256},
        {...parent,kind:'image',mimeType:'image/png',sizeBytes:parentBytes.length,decision:'approve',
            parentAssetId:null,parentRevision:null,parentSha256:null},
    ];
    const templateRow={templateId,version:1,
        documentJson:JSON.stringify({name:'Cart',group:'Ground equipment',unit:'m',upAxis:'Y',
            defaultScale:[1,1,1],legacyAvailableModelsId:null,modelAsset:templateFields.modelAsset}),
        subCategoriesJson:'[]',assetId:imageId,assetRevision:1,assetSha256:thumbnail.sha256,
        note:'Created',restoredFromVersion:null,createdBy:'admin',createdAt:new Date(),
        previewSha256:'e'.repeat(64),versionSha256:templateSha256,requestSha256:'d'.repeat(64)};
    const templateRows=[templateRow];
    function addTemplate(version:number,fields:Partial<typeof templateFields>={}) {
        const candidate={...templateCandidate,...fields,version};
        const {thumbnail,subCategoryIds,templateId,note,restoredFromVersion,...document}=candidate;
        const row={...templateRow,version,documentJson:JSON.stringify(document),
            assetId:thumbnail?.assetId??null,assetRevision:thumbnail?.revision??null,assetSha256:thumbnail?.sha256??null,
            versionSha256:hashJson(candidate)};
        templateRows.push(row);
        return row;
    }
    const statements:string[]=[];
    const leaseRows:Row[]=[];
    const v3Pins:Row[]=[];
    const leaseAsOf=new Date('2026-11-24T07:00:00.000Z');
    const routes=new Map<string,RequestHandler[]>();
    const requireAdmin:RequestHandler=(_req,_res,next)=>next();
    const app={get(path:string,...handlers:RequestHandler[]){routes.set(path,handlers);},
        post() {}} as unknown as Application;
    let connections=0;
    let commits=0;
    let rollbacks=0;
    function transaction() {
        return {
            async begin(level:number){assert.equal(level,sql.ISOLATION_LEVEL.SERIALIZABLE);},
            async commit(){commits++;},async rollback(){rollbacks++;},
            request(){
                const args:Row={};
                const request={
                    input(name:string,_type:unknown,value:unknown){args[name]=value;return request;},
                    async query(query:string) {
                        statements.push(query);
                        if(/\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE)\b/i.test(query))
                            throw Error('Unexpected SQL write');
                        if(query.includes('DB_NAME()')) return {recordset:[{db:database,id:2,sourceId:1}]};
                        if(query.includes('sp_getapplock')) return {recordset:[{lockStatus:0}]};
                        if(query.includes('OBJECT_ID')&&query.includes('MapPreviewLeases'))
                            return {recordset:[{leases:leaseSchema?1:null,requests:leaseSchema?2:null}]};
                        if(query.includes('SYSUTCDATETIME()')) return {recordset:[{asOf:leaseAsOf}]};
                        if(query.includes('FROM dbo.MapPreviewLeases')) {
                            assert.match(query,/TOP \(5001\)/);
                            assert.match(query,/ExpiresAtUtc\s*>\s*@asOf/);
                            return {recordset:leaseRows.filter(row=>row.expiresAtUtc>args.asOf).slice(0,5001)};
                        }
                        if(query.includes('ContentReleaseAssets')) {
                            assert.match(query,/IF OBJECT_ID\(N'dbo\.ContentReleaseAssets',N'U'\) IS NOT NULL\s+EXEC sys\.sp_executesql/i);
                            assert.match(query,/SELECT TOP \(5001\)/);
                            assert.match(query,/p\.SiteId\s*=\s*r\.SiteId AND p\.ReleaseId\s*=\s*r\.ReleaseId/i);
                            assert.match(query,/State IN \(''candidate'',''approved'',''scheduled'',''published''\)/i);
                            if(!v3Schema) return {};
                            return {recordset:v3Pins.filter(pin=>pin.state!=='superseded').slice(0,5001)};
                        }
                        if(query.includes('OBJECT_ID')) return {recordset:[{head:1,versions:2,heads:3,revisions:4,reviews:5,
                            memberships:6,assetHeads:7,assetRevisions:8,assetReviews:9,
                            modelHeads:10,modelRevisions:11,modelReviews:12,derivatives:13}]};
                        if(query.includes('MapPreviewState')) return {recordset:[{Revision:count}]};
                        if(query.includes('MapPreviewVersions')) return {recordset:versions.slice(0,5001)};
                        if(query.includes('TOP (5001)')&&query.includes('ModelAssetVersions'))
                            return {recordset:modelRows.slice(0,5001)};
                        if(query.includes('TOP (5001)')&&query.includes('ImageVersions'))
                            return {recordset:imageRows.slice(0,5001)};
                        if(query.includes('ModelTemplateVersions')) {
                            if(args.version!==undefined) return {recordset:templateRows.filter(row=>
                                row.templateId===args.templateId&&row.version===args.version)};
                            assert.match(query,/SELECT TOP \(5001\)/);
                            return {recordset:templateRows.slice(0,5001).map(({templateId,version})=>({templateId,version}))};
                        }
                        if(query.includes('ModelAssetVersions')&&query.includes('Bytes AS bytes'))
                            return {recordset:[{bytes:args.revision===2?modelBytes2:modelBytes,
                                sha256:args.revision===2?digest(modelBytes2):model.sha256,
                                format:'glb',sizeBytes:args.revision===2?modelBytes2.length:modelBytes.length}]};
                        if(query.includes('ModelAssetVersions')) return {recordset:modelRows.filter(row=>row.assetId===args.id)};
                        if(query.includes('ImageVersions')&&query.includes('Bytes AS bytes')) {
                            const bytes=args.assetId===imageId?imageBytes:parentBytes;
                            return {recordset:[{bytes,sha256:digest(bytes),mimeType:'image/png',sizeBytes:bytes.length}]};
                        }
                        throw Error('Unexpected SQL: '+query);
                    },
                };
                return request;
            },
        };
    }
    registerStagingPublicationRoutes(app,{requireAdmin,enabled:()=>enabled,sql,
        async getDbConnection(){connections++;return {transaction} as unknown as sql.ConnectionPool;}});
    async function request(overrides:Row={}) {
        const handlers=routes.get(route);
        assert.equal(handlers?.length,3);
        assert.equal(handlers[0],requireAdmin);
        const result={status:200,headers:{} as Record<string,string>,body:null as any};
        const req={originalUrl:route,method:'GET',params:{},...overrides};
        const res={setHeader(name:string,value:string){result.headers[name]=value;},
            status(code:number){result.status=code;return res;},json(data:unknown){result.body=data;}};
        async function dispatch(index:number):Promise<void> {
            const handler=handlers[index];
            if(!handler) return;
            await new Promise<void>((resolve,reject)=>{
                let advanced=false;
                try {
                    Promise.resolve(handler(req as never,res as never,((err?:Error)=>{
                        advanced=true;
                        if(err) reject(err);
                        else dispatch(index+1).then(resolve,reject);
                    }) as never)).then(()=>{if(!advanced) resolve();},reject);
                } catch(error){reject(error);}
            });
        }
        await dispatch(0);
        return result;
    }
    return {request,versions,modelRows,imageRows,templateRow,templateRows,addTemplate,statements,leaseRows,leaseAsOf,v3Pins,
        get connections(){return connections;},get commits(){return commits;},get rollbacks(){return rollbacks;}};
}

test('admin preview includes every publication, pinned template/model, thumbnail ancestry and unknown retention',async()=>{
    const f=fixture({count:103});
    const response=await f.request();
    assert.equal(response.status,200,JSON.stringify(response.body));
    assert.equal(response.headers['Cache-Control'],'no-store');
    const graph=response.body;
    assert.equal(graph.mode,'staging-asset-retention-preview');
    assert.equal(graph.readOnly,true);
    assert.equal(graph.deletionAllowed,false);
    assert.equal(graph.publicRuntimeAllowed,false);
    assert.equal(graph.currentRevision,103);
    assert.equal(graph.publications.length,103);
    assert.equal(graph.publications[0].templates.length,0);
    assert.equal(graph.templates.length,1);
    assert.equal(graph.assets.length,4);
    assert.equal(graph.assets.filter((item:Row)=>item.retention==='required').length,3);
    assert.equal(graph.assets.find((item:Row)=>item.key===`model:${modelId}:2`).retention,'undetermined');
    assert.ok(graph.assets.every((item:Row)=>item.eligibleForDeletion===false));
    assert.equal(graph.coverage.activeStagingPublicationLeases,'bounded-complete');
    assert.deepEqual(graph.coverage.unresolved,['draft-references','other-release-references']);
    assert.equal(graph.coverage.v3ReleaseAssets,undefined);
    assert.equal(graph.v3Releases,undefined);
    assert.equal(graph.v3ReleaseEdges,undefined);
    assert.deepEqual(graph.leases,[]);
    assert.ok(graph.edges.some((edge:Row)=>edge.from===`image:${imageId}:1`&&
        edge.to===`image:${parentId}:1`&&edge.relation==='derived-from'));
    assert.ok(graph.edges.some((edge:Row)=>edge.from===`template:${templateId}:1`&&
        edge.to===`model:${modelId}:1`&&edge.relation==='template-model'));
    assert.equal(f.commits,1);
    assert.equal(f.rollbacks,0);
    assert.ok(f.statements.every(query=>!/\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE)\b/i.test(query)));
});

const v3ReleaseId='0f3e7215-dc00-4b3f-9c91-ac224bd9803e';
const v3Pin={siteId:'default',releaseId:v3ReleaseId,state:'candidate',assetId:imageId,revision:1};

test('V3 releases keep exact image revisions and shared transitive derivation ancestry',async()=>{
    const f=fixture({count:0,v3Schema:true});
    f.templateRows.length=0;
    const rootId='1c97ea9b-9921-42e5-96d7-565db65833d7';
    const unusedId='519c1a51-c5ee-4bd9-9ff1-561ace84aaae';
    f.imageRows.push({...f.imageRows[1],assetId:rootId},{...f.imageRows[1],assetId:unusedId},
        {...f.imageRows[0],revision:2,parentAssetId:null,parentRevision:null,parentSha256:null});
    Object.assign(f.imageRows[1],{parentAssetId:rootId,parentRevision:1,parentSha256:parent.sha256});
    const differentSite='another-site';
    const approvedId='7b633a09-da81-4c09-8f1b-4225769be06a';
    const scheduledId='c3e1fbfb-f793-4555-826b-d70f6d30d3a1';
    f.v3Pins.push(v3Pin,{...v3Pin,siteId:differentSite,state:'published'},
        {...v3Pin,releaseId:approvedId,state:'approved',assetId:parentId},
        {...v3Pin,releaseId:scheduledId,state:'scheduled',assetId:rootId},
        {...v3Pin,releaseId:unusedId,state:'superseded',assetId:unusedId});

    const response=await f.request();
    assert.equal(response.status,200,JSON.stringify(response.body));
    const graph=response.body;
    assert.equal(graph.coverage.v3ReleaseAssets,'bounded-complete');
    assert.deepEqual(graph.coverage.unresolved,['draft-references','other-release-references']);
    assert.deepEqual(graph.publications,[]);
    assert.equal(graph.counts.publications,0);
    assert.equal(graph.counts.v3Releases,4);
    const imageKey=`image:${imageId}:1`;
    const parentKey=`image:${parentId}:1`;
    const rootKey=`image:${rootId}:1`;
    assert.deepEqual(graph.assets.filter((asset:Row)=>asset.retention==='required').map((asset:Row)=>asset.key).sort(),
        [imageKey,parentKey,rootKey].sort());
    assert.ok(graph.assets.every((asset:Row)=>asset.eligibleForDeletion===false));
    assert.equal(graph.deletionAllowed,false);
    const candidateKey=`v3-release:default:${v3ReleaseId}`;
    const publishedKey=`v3-release:${differentSite}:${v3ReleaseId}`;
    assert.deepEqual(graph.v3Releases.slice(0,2),[
        {key:candidateKey,siteId:'default',releaseId:v3ReleaseId,state:'candidate',images:[imageKey]},
        {key:publishedKey,siteId:differentSite,releaseId:v3ReleaseId,state:'published',images:[imageKey]},
    ]);
    const legacyGraphKeys=new Set(graph.assets.map((asset:Row)=>asset.key));
    assert.ok(graph.edges.every((edge:Row)=>legacyGraphKeys.has(edge.from)&&legacyGraphKeys.has(edge.to)));
    assert.equal(graph.counts.edges,graph.edges.length);
    assert.deepEqual(graph.v3ReleaseEdges.slice(0,2),[
        {from:candidateKey,to:imageKey,relation:'v3-release-image'},
        {from:publishedKey,to:imageKey,relation:'v3-release-image'},
    ]);
    assert.equal(graph.edges.filter((edge:Row)=>edge.relation==='derived-from').length,2);
    assert.ok(graph.edges.some((edge:Row)=>edge.from===parentKey&&edge.to===rootKey&&edge.relation==='derived-from'));
    assert.ok(graph.edges.some((edge:Row)=>edge.from===imageKey&&edge.to===parentKey&&edge.relation==='derived-from'));
    assert.equal(f.statements.filter(query=>query.includes('ImageVersions')&&query.includes('Bytes AS bytes')).length,3);
});

test('reports complete empty V3 pin coverage when the table exists',async()=>{
    const response=await fixture({v3Schema:true}).request();
    assert.equal(response.status,200);
    assert.equal(response.body.coverage.v3ReleaseAssets,'bounded-complete');
    assert.deepEqual(response.body.v3Releases,[]);
    assert.deepEqual(response.body.v3ReleaseEdges,[]);
    assert.equal(response.body.counts.v3Releases,0);
});

test('fails closed for invalid, duplicate, orphaned and overflowing V3 release pins or ancestry',async()=>{
    for(const overrides of [{revision:2},{revision:0},{state:null},{assetId:modelId},{releaseId:'invalid'}]) {
        const f=fixture({count:0,v3Schema:true});
        f.v3Pins.push({...v3Pin,...overrides});
        const response=await f.request();
        assert.equal(response.status,409,JSON.stringify(overrides));
        assert.equal(response.body.code,'PUBLICATION_RETENTION_INTEGRITY');
        assert.equal(f.rollbacks,1);
    }
    const duplicate=fixture({count:0,v3Schema:true});
    duplicate.v3Pins.push(v3Pin,{...v3Pin,assetId:imageId.toUpperCase(),releaseId:v3ReleaseId.toUpperCase()});
    assert.equal((await duplicate.request()).body.code,'PUBLICATION_RETENTION_INTEGRITY');

    const corrupt=fixture({count:0,v3Schema:true});
    corrupt.v3Pins.push(v3Pin);
    corrupt.imageRows[0].parentSha256='0'.repeat(64);
    assert.equal((await corrupt.request()).body.code,'PUBLICATION_RETENTION_INTEGRITY');

    const overflow=fixture({count:0,v3Schema:true});
    overflow.v3Pins.push(...Array.from({length:5001},()=>v3Pin));
    const bounded=await overflow.request();
    assert.equal(bounded.status,409);
    assert.equal(bounded.body.code,'PUBLICATION_RETENTION_LIMIT');
    assert.equal(overflow.rollbacks,1);
});

const activeLeaseId='92daf2b7-fe41-48ad-8268-abef17546c59';
function addActiveLease(f:ReturnType<typeof fixture>,extras:Row={}) {
    f.leaseRows.push({leaseId:activeLeaseId,publicationRevision:1,manifestSha256:f.versions[0].ManifestSha256,
        leaseRevision:2,expiresAtUtc:new Date('2026-11-24T07:05:00.000Z'),...extras});
}

test('V3 edges count toward the shared retention graph bound',async()=>{
    const f=fixture({count:5000,v3Schema:true});
    for(let index=0;index<5000;index++) {
        const suffix=String(index).padStart(12,'0');
        addActiveLease(f,{leaseId:`00000000-0000-4000-8000-${suffix}`});
        f.v3Pins.push({...v3Pin,releaseId:`00000000-0000-4000-9000-${suffix}`});
    }
    const response=await f.request();
    assert.equal(response.status,409);
    assert.equal(response.body.code,'PUBLICATION_RETENTION_LIMIT');
    assert.match(response.body.error,/Asset references exceed/);
    assert.equal(f.rollbacks,1);
});

test('roots an active staging lease at its exact historical publication and excludes the expiry boundary',async()=>{
    const f=fixture();
    addActiveLease(f);
    addActiveLease(f,{leaseId:'f1a04436-5834-42ef-aebe-73eab9410d98',expiresAtUtc:f.leaseAsOf});
    const response=await f.request();
    assert.equal(response.status,200,JSON.stringify(response.body));
    const graph=response.body;
    const key=`lease:${activeLeaseId}`;
    assert.equal(graph.leaseAsOfUtc,f.leaseAsOf.toISOString());
    assert.equal(graph.counts.activeLeases,1);
    assert.deepEqual(graph.leases,[{key,leaseId:activeLeaseId,publicationRevision:1,
        manifestSha256:f.versions[0].ManifestSha256,leaseRevision:2,expiresAtUtc:'2026-11-24T07:05:00.000Z'}]);
    assert.deepEqual(graph.edges.filter((edge:Row)=>edge.from===key),
        [{from:key,to:'publication:1',relation:'leases-publication'}]);
    assert.equal(graph.deletionAllowed,false);
});

test('fails closed when lease bindings, schema or active lease coverage are incomplete',async()=>{
    for(const binding of [{manifestSha256:'a'.repeat(64)},{publicationRevision:4}]) {
        const f=fixture();
        addActiveLease(f,binding);
        const response=await f.request();
        assert.equal(response.status,409);
        assert.equal(response.body.code,'PUBLICATION_RETENTION_INTEGRITY');
    }
    const missing=await fixture({leaseSchema:false}).request();
    assert.equal(missing.status,503);
    assert.equal(missing.body.code,'PUBLICATION_LEASE_SCHEMA_REQUIRED');
    const overflow=fixture();
    for(let index=0;index<5001;index++) addActiveLease(overflow);
    const bounded=await overflow.request();
    assert.equal(bounded.status,409);
    assert.equal(bounded.body.code,'PUBLICATION_RETENTION_LIMIT');
});

test('fails closed for incomplete publication history and altered saved manifest SHA-256',async()=>{
    const missing=fixture();
    missing.versions.splice(1,1);
    const first=await missing.request();
    assert.equal(first.status,409);
    assert.equal(first.body.code,'PUBLICATION_INTEGRITY');
    assert.equal(missing.rollbacks,1);
    const changed=fixture();
    changed.versions[0].ManifestSha256='0'.repeat(64);
    const second=await changed.request();
    assert.equal(second.status,409);
    assert.equal(second.body.code,'PUBLICATION_INTEGRITY');
    assert.equal(changed.rollbacks,1);
});

test('retains exact asset revisions from saved draft and historical templates before any publication',async()=>{
    const f=fixture({count:0});
    f.templateRows.length=0;
    f.addTemplate(1,{modelAsset:model2,thumbnail});
    const draft=f.addTemplate(2,{modelAsset:model2,thumbnail:null});
    const legacyFields={name:'Legacy cart',group:'Ground equipment',unit:'m',upAxis:'Y',
        defaultScale:[1,1,1],legacyAvailableModelsId:42};
    const legacyId='55555555-5555-4555-8555-555555555555';
    f.templateRows.push({...f.templateRow,templateId:legacyId,
        documentJson:JSON.stringify(legacyFields),assetId:null,assetRevision:null,assetSha256:null,
        versionSha256:hashJson({...legacyFields,subCategoryIds:[],thumbnail:null,templateId:legacyId,version:1,
            note:'Created',restoredFromVersion:null})});
    const response=await f.request();
    assert.equal(response.status,200,JSON.stringify(response.body));
    const graph=response.body;
    assert.equal(graph.coverage.templateVersions,'bounded-complete');
    assert.deepEqual(graph.publications,[]);
    const oldKey=`template:${templateId}:1`;
    const draftKey=`template:${templateId}:2`;
    const modelKey=`model:${modelId}:2`;
    const thumbnailKey=`image:${imageId}:1`;
    const parentKey=`image:${parentId}:1`;
    assert.equal(graph.counts.templates,3);
    assert.deepEqual(graph.templates,[{
        key:oldKey,templateId,version:1,templateSha256:f.templateRows[0].versionSha256,
        modelAssetKey:modelKey,thumbnailAssetKey:thumbnailKey,
    },{
        key:draftKey,templateId,version:2,templateSha256:draft.versionSha256,
        modelAssetKey:modelKey,thumbnailAssetKey:null,
    },{
        key:`template:${legacyId}:1`,templateId:legacyId,version:1,templateSha256:f.templateRows[2].versionSha256,
        modelAssetKey:null,thumbnailAssetKey:null,
    }]);
    assert.deepEqual(graph.edges.filter((edge:Row)=>edge.from===oldKey),[
        {from:oldKey,to:modelKey,relation:'template-model'},
        {from:oldKey,to:thumbnailKey,relation:'template-thumbnail'},
    ]);
    assert.deepEqual(graph.edges.filter((edge:Row)=>edge.from===draftKey),[
        {from:draftKey,to:modelKey,relation:'template-model'},
    ]);
    assert.ok(graph.edges.some((edge:Row)=>edge.from===thumbnailKey&&edge.to===parentKey&&edge.relation==='derived-from'));
    assert.deepEqual(graph.assets.filter((asset:Row)=>asset.retention==='required').map((asset:Row)=>asset.key).sort(),
        [modelKey,thumbnailKey,parentKey].sort());
    assert.ok(graph.assets.every((asset:Row)=>asset.eligibleForDeletion===false));
    assert.equal(graph.deletionAllowed,false);
    assert.ok(f.statements.every(query=>!query.includes('Bytes AS bytes')));
});

test('reports saved and published templates together without duplicate graph nodes or edges',async()=>{
    const f=fixture();
    f.addTemplate(2,{modelAsset:model2});
    const response=await f.request();
    assert.equal(response.status,200,JSON.stringify(response.body));
    const graph=response.body;
    const publishedKey=`template:${templateId}:1`;
    const draftKey=`template:${templateId}:2`;
    assert.deepEqual(graph.templates.map((template:Row)=>template.key),[publishedKey,draftKey]);
    assert.deepEqual(graph.publications.map((publication:Row)=>publication.templates),[[],[publishedKey],[publishedKey]]);
    assert.equal(graph.edges.filter((edge:Row)=>edge.from===publishedKey).length,2);
    assert.equal(graph.edges.filter((edge:Row)=>edge.relation==='derived-from').length,1);
});

test('fails closed on invalid saved template digests and dangling or changed draft asset pins',async()=>{
    const tampered=fixture({count:0});
    tampered.templateRow.versionSha256='0'.repeat(64);
    const changedTemplate=await tampered.request();
    assert.equal(changedTemplate.status,409);
    assert.equal(changedTemplate.body.code,'WP12_TEMPLATE_INTEGRITY');

    const missing=fixture({count:0});
    missing.addTemplate(2,{modelAsset:model2});
    missing.modelRows.pop();
    const missingModel=await missing.request();
    assert.equal(missingModel.status,409);
    assert.equal(missingModel.body.code,'PUBLICATION_RETENTION_INTEGRITY');

    const changedParent=fixture({count:0});
    changedParent.imageRows[0].parentSha256='0'.repeat(64);
    const changedImage=await changedParent.request();
    assert.equal(changedImage.status,409);
    assert.equal(changedImage.body.code,'PUBLICATION_RETENTION_INTEGRITY');
});

test('fails closed when the saved template version scan exceeds its bound',async()=>{
    const f=fixture({count:0});
    for(let version=2;version<=5001;version++) f.addTemplate(version);
    const response=await f.request();
    assert.equal(response.status,409);
    assert.equal(response.body.code,'PUBLICATION_RETENTION_LIMIT');
    assert.equal(f.rollbacks,1);
    assert.ok(f.statements.every(query=>!query.includes('v.Version=@version')));
});

test('fails closed on missing model revision, changed template digest and invalid thumbnail parent',async()=>{
    const missing=fixture();
    missing.modelRows.splice(0,1);
    assert.equal((await missing.request()).body.code,'PUBLICATION_RETENTION_INTEGRITY');
    const tampered=fixture();
    tampered.templateRow.versionSha256='0'.repeat(64);
    assert.equal((await tampered.request()).body.code,'WP12_TEMPLATE_INTEGRITY');
    const parentMismatch=fixture();
    parentMismatch.imageRows[0].parentSha256='0'.repeat(64);
    assert.equal((await parentMismatch.request()).body.code,'PUBLICATION_RETENTION_INTEGRITY');
});

test('historical model revisions remain required after a newer publication',async()=>{
    const f=fixture();
    const olderModel={assetId:modelId,revision:2,sha256:digest(modelBytes2),
        format:'glb',sizeBytes:modelBytes2.length};
    f.modelRows[1].decision='approve';
    const prior=JSON.parse(f.versions[0].ManifestJson);
    prior.assets=[olderModel];
    f.versions[0].ManifestJson=JSON.stringify(prior);
    f.versions[0].ManifestSha256=hashJson(prior);
    const response=await f.request();
    assert.equal(response.status,200,JSON.stringify(response.body));
    assert.equal(response.body.assets.find((item:Row)=>item.key===`model:${modelId}:2`).retention,'required');
    assert.ok(response.body.edges.some((edge:Row)=>edge.from==='publication:1'&&
        edge.to===`model:${modelId}:2`));
});

test('repointing an already published template version in a later manifest fails closed',async()=>{
    const f=fixture();
    const another={assetId:modelId,revision:2,sha256:digest(modelBytes2),
        format:'glb',sizeBytes:modelBytes2.length};
    f.modelRows[1].decision='approve';
    const altered=JSON.parse(f.versions[2].ManifestJson);
    altered.assets.push(another);
    altered.templates[0].modelAsset={assetId:modelId,revision:2,sha256:another.sha256};
    f.versions[2].ManifestJson=JSON.stringify(altered);
    f.versions[2].ManifestSha256=hashJson(altered);
    const response=await f.request();
    assert.equal(response.status,409);
    assert.equal(response.body.code,'PUBLICATION_RETENTION_INTEGRITY');
});

test('rejects truncated retention coverage instead of suggesting deletion',async()=>{
    const tooLong=fixture({count:5001});
    const response=await tooLong.request();
    assert.equal(response.status,409);
    assert.equal(response.body.code,'PUBLICATION_RETENTION_LIMIT');
    assert.equal(tooLong.commits,0);
});

test('requires staging admin gate and independently verifies staging database identity',async()=>{
    const disabled=fixture({enabled:false});
    const response=await disabled.request();
    assert.equal(response.status,503);
    assert.equal(response.body.code,'PUBLICATION_DISABLED');
    assert.equal(disabled.connections,0);
    const query=fixture();
    assert.equal((await query.request({originalUrl:route+'?unsafe=1'})).body.code,'PUBLICATION_INVALID');
    assert.equal(query.connections,0);
    const source=fixture({database:'MappedIn3DModels'});
    const denied=await source.request();
    assert.equal(denied.status,503);
    assert.equal(denied.body.code,'STAGING_ONLY');
    assert.equal(source.commits,0);
});
