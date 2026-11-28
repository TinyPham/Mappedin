import test from 'node:test';
import assert from 'node:assert/strict';

const ID='11111111-1111-4111-8111-111111111111';
const OTHER='22222222-2222-4222-8222-222222222222';
const SOURCE='33333333-3333-4333-8333-333333333333';
const sourceKey='legacy-import:v1';
function api():any {
    let result:any;
    try {result=require('./placeImpact');} catch(error:any) {if(error.code!=='MODULE_NOT_FOUND') throw error;}
    assert.ok(result?.readPlaceImpact,'WP07 read-only impact implementation is required');
    return result;
}
function evidence():any {
    return {
        place:{PlaceId:ID,LegacyAreaListID:12,IdentityKind:'legacy_unknown',Lifecycle:'published',
            SourceArtifactId:SOURCE,SourceKey:sourceKey,SourceKind:'legacy_unknown',IsPublished:true,
            BindingVersionId:3,VersionNo:1,ReleaseState:'published',SourceAreaListID:12,
            SourceMappedinID:'duplicate-id',MappedinID:'duplicate-id',FloorId:'44444444-4444-4444-8444-444444444444',
            SourceFloorKey:'floor-a',BindingSourceFloorKey:'floor-a',FloorLifecycle:'published'},
        duplicates:[{PlaceId:OTHER,AreaListID:13,MappedinID:'duplicate-id'},{PlaceId:ID,AreaListID:12,MappedinID:'duplicate-id'}],
        conflict:{ResolutionState:'pending',DistinctAreaListCount:2},
        sourceContentRows:[{VN:'Source text',EN:null,Password:'DO_NOT_RETURN',OverridesJson:'DO_NOT_RETURN'}],
        draft:{Revision:2,BaseContentHash:'a'.repeat(64),DraftSha256:'b'.repeat(64),OverridesJson:'DO_NOT_RETURN'},
        references:{areaInformation:[{InformationID:15,AreaListID:12,RowSha256:'c'.repeat(64),RunUrl:'DO_NOT_RETURN'}],
            areaCategory:[{AssignmentID:9,AreaListID:12,SubCategoryID:7,CategoryID:1}],
            areaColor:[{AreaColorID:5,MappedinID:'duplicate-id',ColorHex:'#ffffff',UpdatedBy:'DO_NOT_RETURN'}],
            areaVisual:[{MappedinID:'duplicate-id',RowSha256:'d'.repeat(64),StyleJson:'DO_NOT_RETURN'}],
            kioskDevices:[{KioskId:'kiosk-a',OriginMappedinID:'duplicate-id',IsActive:true,Password:'DO_NOT_RETURN'}],
            flightGate:[{GateNo:1,AreaListID:12,MappedinID:'duplicate-id',IsActive:true}],
            flightBelt:[],flightCheckIn:[],models3D:[{Model3DID:7,UUID:'model-a',FloorId:'floor-a',Revision:3,ModelURL:'DO_NOT_RETURN'}],
            locationAsset:[{Id:8,UUID:'asset-a',FloorId:'floor-a',Description:'DO_NOT_RETURN'}]}
    };
}
function fixture(options:any={}) {
    const events:any[]=[],inputs:any[]=[];const data=evidence();
    const tx={begin:async()=>events.push('begin'),commit:async()=>events.push('commit'),rollback:async()=>events.push('rollback'),
        request(){const bound:Record<string,any>={};return {input(name:string,_type:any,value:any){inputs.push({name,value});bound[name]=value;return this;},
            async query(text:string){
                events.push(text);
                if(text.includes('DB_NAME()')) return {recordset:[options.nonStaging?{db:'MappedIn3DModels',id:5,sourceId:5}:{db:'MappedIn3DModels_STG',id:8,sourceId:5}]};
                if(text.includes('sp_getapplock')) return {recordset:[{lockStatus:options.lockFailure?-1:0}]};
                if(text.includes('wp07:identity')) {
                    if(options.missing||bound.placeId===OTHER&&options.targetMissing) return {recordset:[]};
                    const place=bound.placeId===OTHER?{...data.place,PlaceId:OTHER,LegacyAreaListID:13,
                        SourceAreaListID:13,BindingVersionId:8}:data.place;
                    return {recordset:[place]};
                }
                if(text.includes('wp07:duplicates')) return {recordset:data.duplicates};
                if(text.includes('wp07:conflict')) return {recordset:[data.conflict]};
                if(text.includes('wp07:content')) return {recordset:data.sourceContentRows};
                if(text.includes('wp07:schema')) return {recordset:[{draftReady:options.noDraft?0:1}]};
                if(text.includes('wp07:draft')) return {recordset:[data.draft]};
                if(text.includes('wp07:references')) return {recordsets:Object.values(data.references)};
                throw Error(`Unexpected statement: ${text}`);
            }};}};
    const pool={transaction:()=>tx,request:()=>{throw Error('All reads must use the pinned transaction');}};
    const types={ISOLATION_LEVEL:{SERIALIZABLE:4},UniqueIdentifier:'uuid',Int:'int',NVarChar:()=> 'nvarchar'};
    return {pool,types,events,inputs};
}

test('WP07 validates stable UUID, explicit source and exact query before connecting',()=>{
    const {validateImpactInput}=api();
    assert.deepEqual(validateImpactInput(ID.toUpperCase(),{sourceKey}),{placeId:ID,sourceKey});
    for(const id of ['duplicate-id','12',null,'',`${ID} OR 1=1`]) assert.throws(()=>validateImpactInput(id,{sourceKey}),(e:any)=>e.status===400);
    for(const query of [{},null,{sourceKey:['legacy-import:v1']},{sourceKey:'other'},{sourceKey,apply:true},{sourceKey,mappedinId:'duplicate-id'}])
        assert.throws(()=>validateImpactInput(ID,query),(e:any)=>e.status===400);
});

test('WP07 report retains ambiguous IDs, never chooses a canonical duplicate, and blocks all writes',()=>{
    const report=api().buildImpactReport(evidence());
    assert.equal(report.placeId,ID);assert.equal(report.readOnly,true);
    assert.equal(report.identity.areaListId,12);assert.equal(report.identity.mappedinId,'duplicate-id');
    assert.equal(report.ambiguity.duplicateMappedinId,true);
    assert.deepEqual(report.ambiguity.candidates.map((row:any)=>row.placeId).sort(),[ID,OTHER]);
    assert.equal(report.references.areaColor.ambiguous,true);
    assert.equal(report.references.flightGate.ambiguous,true);
    for(const name of ['models3D','locationAsset']) {
        assert.equal(report.references[name].relation,'floor-scope');assert.equal(report.references[name].directBinding,false);
    }
    for(const flag of ['applyAllowed','geometrySwitchAllowed','publicRuntimeAllowed']) assert.equal(report[flag],false);
    for(const code of ['WP04_VENDOR_ARTIFACT_REQUIRED','WP04_VENDOR_LICENSE_REQUIRED','LEGACY_UNKNOWN_IDENTITY'])
        assert.ok(report.blockers.some((blocker:any)=>blocker.code===code));
    assert.equal(Object.prototype.hasOwnProperty.call(report.ambiguity,'canonicalPlaceId'),false);
    assert.equal(JSON.stringify(report).includes('DO_NOT_RETURN'),false,'No arbitrary JSON, URLs, or credentials can escape');
});

test('WP07 evidence hashes are stable under row/key ordering and change with referenced evidence',()=>{
    const build=api().buildImpactReport,a=evidence(),b=evidence();
    b.duplicates.reverse(); b.place=Object.fromEntries(Object.entries(b.place).reverse());
    assert.deepEqual(build(a),build(b));
    const report=build(a);assert.match(report.source.metadataSha256,/^[a-f0-9]{64}$/);
    assert.match(report.content.sourceHash,/^[a-f0-9]{64}$/);assert.equal(report.content.draftRevision,2);
    for(const ref of Object.values(report.references) as any[]) {assert.equal(ref.count,ref.rows.length);assert.match(ref.sha256,/^[a-f0-9]{64}$/);}
    b.references.models3D[0].Revision++;
    assert.notEqual(build(b).evidenceSha256,report.evidenceSha256);
    b.sourceContentRows.push({VN:'Ambiguous second info row'});
    assert.equal(build(b).content.sourceHash,null);
    assert.ok(build(b).blockers.some((row:any)=>row.code==='AMBIGUOUS_INFORMATION'));
});

test('WP07 typed identities keep the slice blocker without a misleading legacy_unknown blocker',()=>{
    for(const kind of ['physical','service']) {
        const data=evidence();data.place.IdentityKind=kind;
        const report=api().buildImpactReport(data);
        assert.ok(!report.blockers.some((row:any)=>row.code==='LEGACY_UNKNOWN_IDENTITY'));
        assert.ok(report.blockers.some((row:any)=>row.code==='WP07_APPLY_NOT_IMPLEMENTED'));
        assert.equal(report.applyAllowed,false);
    }
});

test('WP07 binding/source drift stays a blocker instead of altering the selected identity',()=>{
    const data=evidence();data.place.SourceMappedinID='old-id';data.place.SourceAreaListID=99;
    const report=api().buildImpactReport(data);
    assert.equal(report.identity.areaListId,12);assert.equal(report.currentBinding.sourceAreaListId,99);
    assert.equal(report.ambiguity.bindingDrift,true);
    assert.ok(report.blockers.some((row:any)=>row.code==='CURRENT_BINDING_DRIFT'));
});

test('WP07 preserves database-collation duplicate evidence and never substitutes a missing current floor',()=>{
    const data=evidence();
    data.duplicates[0].MappedinID='DUPLICATE-ID';
    for(const row of data.duplicates) row.DuplicateCount=2;
    data.place.CurrentFloorId=null;
    const report=api().buildImpactReport(data);
    assert.equal(report.ambiguity.duplicateMappedinId,true,'SQL collation evidence must survive case/spelling differences');
    assert.equal(report.floor.floorId,null,'The historic bound floor cannot stand in for an unresolved current floor');
    assert.equal(report.floor.bindingFloorId,data.place.FloorId);
});

test('WP07 reader pins transaction, checks STG, takes shared WP05 lock then uses SELECT-only evidence',async()=>{
    const f=fixture();const report=await api().readPlaceImpact(f.pool,f.types,ID,{sourceKey},{enabled:true});
    assert.equal(report.placeId,ID);assert.equal(f.events[0],'begin');assert.match(f.events[1],/DB_NAME\(\)/);
    assert.match(f.events[2],/WP05:site:default/);assert.match(f.events[2],/@LockMode=N'Shared'/);
    assert.equal(f.events.at(-1),'commit');
    const statements=f.events.filter(event=>!['begin','commit','rollback'].includes(event));
    for(const statement of statements) assert.doesNotMatch(statement,/\b(?:INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE|DROP|TRUNCATE)\b/i);
    assert.ok(f.inputs.some(input=>input.name==='placeId'&&input.value===ID));
    assert.ok(f.inputs.some(input=>input.name==='areaId'&&input.value===12));
    assert.ok(statements.some(text=>/AreaListID=@areaId OR .*MappedinID/s.test(text)),'Flight references include both legacy keys');
    assert.ok(statements.every(text=>!/SELECT\s+\*/i.test(text)),'Explicit evidence columns only');
});

test('WP07 rejects disabled reads before transaction and rolls back unsafe databases, contention and missing IDs',async()=>{
    const {readPlaceImpact}=api(),disabled=fixture();
    await assert.rejects(readPlaceImpact(disabled.pool,disabled.types,ID,{sourceKey}),(e:any)=>e.status===503);
    assert.equal(disabled.events.length,0);
    for(const [options,code] of [[{nonStaging:true},'STAGING_ONLY'],[{lockFailure:true},'RELEASE_BUSY'],[{missing:true},'PLACE_NOT_FOUND']] as any[]) {
        const f=fixture(options);
        await assert.rejects(readPlaceImpact(f.pool,f.types,ID,{sourceKey},{enabled:true}),(e:any)=>e.code===code);
        assert.equal(f.events.at(-1),'rollback');assert.ok(!f.events.includes('commit'));
        if(options.nonStaging) assert.equal(f.events.length,3);
    }
});

test('WP07 handles optional draft schema without inferring or writing a draft',async()=>{
    const f=fixture({noDraft:true}),report=await api().readPlaceImpact(f.pool,f.types,ID,{sourceKey},{enabled:true});
    assert.equal(report.content.draftRevision,null);
    assert.ok(!f.events.some(event=>event.includes('wp07:draft')));
});

test('WP07 registers admin GETs and sanitizes failures without opening mutation routes',async()=>{
    const routes:any[]=[],requireAdmin=()=>{};let connections=0;
    const app={get:(...args:any[])=>routes.push(args)};
    const deps:any={requireAdmin,getDbConnection:async()=>{connections++;throw Error('password=DO_NOT_RETURN');},sql:{},enabled:()=>false};
    api().registerPlaceImpactRoutes(app,deps);
    assert.deepEqual(routes.map(route=>route[0]),['/api/admin/places/:placeId/impact','/api/admin/places/:placeId/remap-preview']);
    assert.ok(routes.every(route=>route[1]===requireAdmin));
    const call=async(query:any={sourceKey},placeId:any=ID,route=0)=>{
        const result:any={headers:{},statusCode:200};const res:any={setHeader:(k:string,v:string)=>result.headers[k]=v,
            status(code:number){result.statusCode=code;return res;},json(body:any){result.body=body;return res;}};
        await routes[route][2]({params:{placeId},query},res);return result;
    };
    assert.equal((await call()).statusCode,503);assert.equal(connections,0);
    deps.enabled=()=>true;
    assert.equal((await call({sourceKey,extra:'no'})).statusCode,400);assert.equal(connections,0);
    const failure=await call();assert.equal(failure.statusCode,500);assert.equal(failure.headers['Cache-Control'],'no-store');
    assert.equal(JSON.stringify(failure).includes('DO_NOT_RETURN'),false);
    const malformed=await call({sourceKey,targetPlaceId:ID,expectedEvidenceSha256:'a'.repeat(64)},ID,1);
    assert.equal(malformed.statusCode,400);
    assert.equal(connections,1,'Invalid preview must be rejected before connection');
});

test('WP07 preview pairs explicitly chosen stable Places in one guarded read and reports the target binding',async()=>{
    const {readPlaceImpact,readRemapPreview}=api();
    const original=fixture();
    const source=await readPlaceImpact(original.pool,original.types,ID,{sourceKey},{enabled:true});
    const f=fixture();
    const query={sourceKey,targetPlaceId:OTHER.toUpperCase(),expectedEvidenceSha256:source.evidenceSha256};
    const report=await readRemapPreview(f.pool,f.types,ID,query,{enabled:true});
    assert.equal(report.mode,'staging-remap-preview-read-only');
    assert.equal(report.source.evidenceSha256,source.evidenceSha256);
    assert.equal(report.target.placeId,OTHER);
    assert.equal(report.target.currentBinding.bindingVersionId,8);
    assert.ok(report.blockers.some((blocker:any)=>blocker.code==='TARGET_ALREADY_BOUND'));
    assert.equal(report.readOnly,true);
    for(const flag of ['applyAllowed','geometrySwitchAllowed','publicRuntimeAllowed','geometryOverlayAvailable'])
        assert.equal(report[flag],false);
    assert.match(report.previewSha256,/^[a-f0-9]{64}$/);
    assert.deepEqual(report,await readRemapPreview(fixture().pool,f.types,ID,query,{enabled:true}));
    assert.equal(f.events.filter(event=>event==='begin').length,1);
    assert.equal(f.events.filter(event=>event.includes('wp07:identity')).length,2);
    assert.equal(f.events.at(-1),'commit');
});

test('WP07 preview rejects stale evidence before reading target, missing target and unsafe database',async()=>{
    const {readPlaceImpact,readRemapPreview}=api();
    const original=fixture();
    const source=await readPlaceImpact(original.pool,original.types,ID,{sourceKey},{enabled:true});
    const query={sourceKey,targetPlaceId:OTHER,expectedEvidenceSha256:source.evidenceSha256};
    for (const [options,expectedCode,expectedIdentityReads] of [
        [{},'STALE_IMPACT_EVIDENCE',1],[{targetMissing:true},'PLACE_NOT_FOUND',2],[{nonStaging:true},'STAGING_ONLY',0]
    ] as const){
        const f=fixture(options);
        const input=expectedCode==='STALE_IMPACT_EVIDENCE'?{...query,expectedEvidenceSha256:'a'.repeat(64)}:query;
        await assert.rejects(readRemapPreview(f.pool,f.types,ID,input,{enabled:true}),(error:any)=>error.code===expectedCode);
        assert.equal(f.events.filter(event=>event.includes('wp07:identity')).length,expectedIdentityReads);
        assert.equal(f.events.at(-1),'rollback');
    }
    for(const input of [{...query,targetPlaceId:ID.toUpperCase()},{...query,targetPlaceId:['bad']},
        {...query,expectedEvidenceSha256:'bad'},{...query,apply:'true'}]){
        const f=fixture();
        await assert.rejects(readRemapPreview(f.pool,f.types,ID,input,{enabled:true}),(error:any)=>error.status===400);
        assert.deepEqual(f.events,[]);
    }
});
