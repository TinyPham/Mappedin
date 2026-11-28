import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {buildRelease,sourceAuthority,verifyRelease,type Snapshot} from './manifest';

// A missing implementation is an assertion failure during the initial red run.
let api:any={};
try {api=require('./placeContentSnapshot');} catch(error:any) {if(error.code!=='MODULE_NOT_FOUND') throw error;}
const sourceId='715a93f3-813e-455c-8dfb-dc6039c70386',placeId='715a93f3-813e-455c-8dfb-dc6039c70387';
const fields=['VN','EN','ZH','JA','KO','InformationVI','InformationEN','InformationZH','InformationJA','InformationKO',
    'LocationDetail_VN','LocationDetail_EN','LocationDetail_ZH','LocationDetail_JA','LocationDetail_KO','Phone','OpeningHours'];
const snapshot=():Snapshot=>({source:[{SourceArtifactId:sourceId,SourceKey:'legacy-import:v1',IsPublished:true}],
    places:[{PlaceId:placeId,LegacyAreaListID:7,MappedinID:'shape',FloorID:null,IdentityKind:'physical',Lifecycle:'published',
        Name:'Source fallback must stay unchanged',VN:'Nguồn',EN:'Source',ZH:null,JA:null,KO:null}],
    information:[{InformationID:99,AreaListID:7,InformationVI:'Mô tả',Phone:'123',OpeningHours:null}],
    taxonomy:{categories:[],subcategories:[],assignments:[]},floors:{registry:[],translations:[]},
    bindings:{geometry:[{SourceArtifactId:sourceId,PlaceId:placeId,SourceAreaListID:7,SourceMappedinID:'shape',FloorId:null,
        IsCurrent:true,ReleaseState:'published'}],floors:[],occupancy:[]},aliases:[],operations:[],providerGenerations:[]});
function row(raw=snapshot(),changes:any={VN:'Đã sửa',InformationEN:'Edited',Phone:null}) {
    const flat={...raw.places[0],...raw.information[0]};
    const content=Object.fromEntries([...fields].sort().map(key=>[key,flat[key]??null]));
    return {SourceArtifactId:sourceId,PlaceId:placeId,Revision:1,
        BaseContentHash:createHash('sha256').update(JSON.stringify(content),'utf8').digest('hex'),OverridesJson:JSON.stringify(changes)};
}

test('new profile capture gates required values for every Place, including Places without a draft',()=>{
    assert.equal(typeof api.assertProfileSnapshotComplete,'function');
    const {DEFAULT_PLACE_PROFILE_REGISTRY}=require('../places/placeProfileRegistryModel');
    const registry=structuredClone(DEFAULT_PLACE_PROFILE_REGISTRY);
    registry.fields=[{id:'capacity',label:'Capacity',type:'number',required:true,min:0}];
    const raw=snapshot();
    assert.throws(()=>api.assertProfileSnapshotComplete(raw,registry,[]),(e:any)=>e.code==='PROFILE_REQUIRED_DATA_MISSING');
    const profiles=[{placeId:placeId.toLowerCase(),revision:1,extended:{locales:{},custom:{capacity:0}}}];
    assert.doesNotThrow(()=>api.assertProfileSnapshotComplete(raw,registry,profiles));
    assert.equal(raw.places[0].VN,'Nguồn');
    const two=structuredClone(raw);two.places.push({...two.places[0],PlaceId:'another-place',LegacyAreaListID:8});
    assert.throws(()=>api.assertProfileSnapshotComplete(two,registry,profiles),(e:any)=>e.code==='PROFILE_REQUIRED_DATA_MISSING');
    registry.fields[0].required=false;
    assert.doesNotThrow(()=>api.assertProfileSnapshotComplete(two,registry,profiles));
});
const apply=(raw:Snapshot,rows:any[])=>{assert.equal(typeof api.applyPlaceContentOverrides,'function');return api.applyPlaceContentOverrides(raw,rows) as Snapshot;};
const release=(value:Snapshot)=>buildRelease({releaseId:sourceId,siteId:'default',label:'Test',createdAt:'2026-11-16T00:00:00.000Z',
    createdBy:'test',restoredFromReleaseId:null,snapshot:value});

test('effective release applies only sparse edited text, preserves source authority and immutable historical release',()=>{
    const raw=snapshot(),before=structuredClone(raw),historical=release(raw);
    const effective=apply(raw,[row(raw)]);
    assert.equal(effective.places[0].VN,'Đã sửa');assert.equal(effective.places[0].EN,'Source');
    assert.equal(effective.places[0].Name,raw.places[0].Name);
    assert.equal(effective.information[0].InformationEN,'Edited');assert.equal(effective.information[0].Phone,null);
    assert.deepEqual(raw,before);assert.deepEqual(effective.taxonomy,raw.taxonomy);assert.deepEqual(effective.floors,raw.floors);
    assert.deepEqual(effective.bindings,raw.bindings);assert.equal(sourceAuthority(effective),sourceAuthority(raw));
    assert.notEqual(release(effective).manifest.contentVersion,historical.manifest.contentVersion);
    assert.deepEqual(verifyRelease(historical).snapshot,before);
    const rollback=release(historical.snapshot);assert.equal(rollback.manifest.contentVersion,historical.manifest.contentVersion);
});

test('source-only base hash detects drift even in untouched text and never hashes effective overridden text',()=>{
    const raw=snapshot(),override=row(raw),changed=structuredClone(raw);changed.information[0].InformationVI='Changed source';
    assert.throws(()=>apply(changed,[override]),(error:any)=>error.status===409&&error.code==='SOURCE_CONTENT_DRIFT');
    assert.deepEqual(apply(raw,[override]),apply(raw,[override]));
});

test('missing information stays absent for names-only edits; explicit information creates text-only row',()=>{
    const raw=snapshot();raw.information=[];
    assert.deepEqual(apply(raw,[row(raw,{VN:null})]).information,[]);
    const effective=apply(raw,[row(raw,{InformationVI:'New info',LocationDetail_EN:null})]);
    assert.equal(effective.information.length,1);assert.equal(effective.information[0].AreaListID,7);
    assert.equal(effective.information[0].InformationVI,'New info');
    assert.equal(effective.information[0].InformationID,null);
    assert.equal(effective.information[0].LocationDetail_EN,null);
});

test('invalid, orphaned, ambiguous, foreign or duplicate overrides fail closed',()=>{
    const raw=snapshot(),valid=row(raw);
    for(const invalid of [{...valid,OverridesJson:'{'},{...valid,OverridesJson:'[]'},
        {...valid,OverridesJson:'{"MappedinID":"forged"}'},{...valid,OverridesJson:'{"VN":7}'},
        {...valid,OverridesJson:'{"VN":"'+ 'x'.repeat(20001)+'"}'},
        {...valid,PlaceId:'unknown'},{...valid,SourceArtifactId:'foreign'},{...valid,Revision:0}]) {
        assert.throws(()=>apply(raw,[invalid]),(error:any)=>error.code==='INVALID_CONTENT_OVERRIDE');
    }
    assert.throws(()=>apply(raw,[valid,valid]),(error:any)=>error.code==='INVALID_CONTENT_OVERRIDE');
    raw.information.push({...raw.information[0],InformationID:100});
    assert.throws(()=>apply(raw,[valid]),(error:any)=>error.code==='INVALID_CONTENT_OVERRIDE');
});

test('empty sparse overrides are valid persisted state after reset and require matching source hash',()=>{
    const raw=snapshot();assert.deepEqual(apply(raw,[row(raw,{})]),raw);
});

test('SQL reader requires both WP06 tables and never treats missing schema or query failure as empty content',async()=>{
    assert.equal(typeof api.readPlaceContentOverrides,'function');
    const statements:string[]=[];
    const db=(ready:boolean)=>({request:()=>({async query(statement:string){
        statements.push(statement);
        if(statement.includes('OBJECT_ID')) return {recordset:[{OverridesReady:ready?1:0,AuditReady:ready?1:0}]};
        return {recordset:[row()]};
    }})});
    await assert.rejects(api.readPlaceContentOverrides(db(false)),(error:any)=>error.status===503&&error.code==='CONTENT_SCHEMA_NOT_READY');
    assert.equal(statements.length,1);
    assert.deepEqual(await api.readPlaceContentOverrides(db(true)),[row()]);
    assert.ok(statements.every(statement=>/^\s*SELECT\b/.test(statement)));
    await assert.rejects(api.readPlaceContentOverrides({request:()=>({query:async()=>{throw Error('unavailable');}})}),
        (error:any)=>error.status===503&&error.code==='CONTENT_CAPTURE_UNAVAILABLE');
});

function serviceFixture() {
    const {createReleaseService}=require('./releaseService');
    const raw=snapshot(),releases=new Map<string,any>();
    let overrides=[row(raw)],revision=0,active:string|null=null;
    const parts=()=>[raw.source,raw.places,raw.information,raw.taxonomy.categories,raw.taxonomy.subcategories,
        raw.taxonomy.assignments,raw.floors.registry,raw.floors.translations,raw.bindings.geometry,
        raw.bindings.floors,raw.bindings.occupancy,raw.operations];
    let section=0;
    const tx={begin:async()=>{section=0;},commit:async()=>{},rollback:async()=>{},request:()=>{
        const values:any={};
        return {input(name:string,_type:any,value:any){values[name]=value;return this;},async query(statement:string):Promise<any> {
            if(statement.startsWith('SELECT DB_NAME')) return {recordset:[{db:'MappedIn3DModels_STG',id:13,sourceId:5}]};
            if(statement.includes('sp_getapplock')) return {recordset:[{lockStatus:0}]};
            if(statement.includes('MapReleaseRequests')) return {recordset:[]};
            if(statement.includes('FROM dbo.MapReleases WHERE ReleaseId')) return {recordset:[releases.get(values.id)]};
            if(statement.includes('INSERT dbo.MapReleases')) {
                releases.set(values.id,{ReleaseId:values.id,SiteId:values.site,Label:values.label,CreatedBy:values.actor,
                    RestoredFromReleaseId:values.restored,ManifestJson:values.manifest,ManifestSha256:values.hash,SnapshotJson:values.snapshot});
                return {rowsAffected:[1]};
            }
            if(statement.includes('SELECT ActiveReleaseId,Revision')) return {recordset:revision?[{ActiveReleaseId:active,Revision:revision}]:[]};
            if(statement.includes('INSERT dbo.MapReleaseChannels')||statement.includes('UPDATE dbo.MapReleaseChannels')) {
                active=values.id;revision++;return {rowsAffected:[1]};
            }
            if(statement.includes('INSERT dbo.MapReleaseEvents')) return {rowsAffected:[1]};
            if(statement.includes('OBJECT_ID')) return {recordset:[{OverridesReady:1,AuditReady:1}]};
            if(statement.includes('FROM dbo.PlaceContentOverrides')) return {recordset:overrides};
            if(statement.includes('FOR JSON PATH')) return {recordset:[{rowsJson:JSON.stringify(parts()[section++])}]};
            if(statement.startsWith('SELECT COUNT(*) AS total')) return {recordset:[{total:raw.places.length}]};
            throw Error(`Unexpected query: ${statement}`);
        }};
    }};
    const type=()=>({});
    const types={ISOLATION_LEVEL:{SERIALIZABLE:4},UniqueIdentifier:type,NVarChar:type,Char:type,Int:type,DateTime2:type,MAX:-1};
    return {service:createReleaseService({transaction:()=>tx},types,{enabled:true}),raw,
        setOverrides:(value:any[])=>{overrides=value;}};
}

test('service candidate captures effective draft; pinned read and rollback survive later stale source hashes',async()=>{
    const db=serviceFixture(),{randomUUID}=require('node:crypto');
    const client={siteId:'default',schemaVersion:'1',capability:'staging-content-reader-v1'};
    const candidate=await db.service.createCandidate({siteId:'default',label:'Edited',idempotencyKey:randomUUID()},'test');
    const captured=await db.service.read(candidate.releaseId,client);
    assert.equal(captured.snapshot.places[0].VN,'Đã sửa');
    db.setOverrides([row(db.raw,{VN:'Later draft'})]);
    const second=await db.service.createCandidate({siteId:'default',label:'Later',idempotencyKey:randomUUID()},'test');
    assert.notEqual((await db.service.read(second.releaseId,client)).manifest.contentVersion,captured.manifest.contentVersion);
    const activate={siteId:'default',channelId:'internal-test',expectedRevision:0,expectedActiveReleaseId:null,
        idempotencyKey:randomUUID(),reason:'test'};
    const published=await db.service.activate(second.releaseId,activate,'test','publish');
    // Drift invalidates draft capture, but must not invalidate historical content rollback.
    db.raw.places[0].EN='New source text';
    await assert.rejects(db.service.createCandidate({siteId:'default',label:'Drifted',idempotencyKey:randomUUID()},'test'),
        (error:any)=>error.code==='SOURCE_CONTENT_DRIFT');
    const pinned=await db.service.read(candidate.releaseId,client);
    assert.equal(pinned.liveContext.compatible,true);assert.deepEqual(pinned.snapshot,captured.snapshot);
    const restored=await db.service.activate(candidate.releaseId,{...activate,expectedRevision:published.assignment.revision,
        expectedActiveReleaseId:published.releaseId,idempotencyKey:randomUUID()},'test','rollback');
    assert.notEqual(restored.releaseId,candidate.releaseId);
    const rollback=await db.service.read(restored.releaseId,client);
    assert.equal(rollback.restoredFromReleaseId,candidate.releaseId);assert.deepEqual(rollback.snapshot,captured.snapshot);
});
