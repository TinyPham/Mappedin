import test from 'node:test';
import assert from 'node:assert/strict';
import {buildRelease,hashJson,sourceAuthority,type Snapshot} from './manifest';
import {createReleaseService} from './releaseService';

const RELEASE_ID='715a93f3-813e-455c-8dfb-dc6039c70386';
const snapshot=():Snapshot=>({
    source:[{SourceArtifactId:'source-1',SourceKey:'legacy-import:v1',SourceKind:'legacy',IsPublished:true}],
    places:[{PlaceId:'place-1',LegacyAreaListID:1,MappedinID:'area-1',FloorID:null,IdentityKind:'physical',Lifecycle:'published'}],
    information:[],taxonomy:{categories:[],subcategories:[],assignments:[]},floors:{registry:[],translations:[]},
    bindings:{geometry:[{BindingVersionId:'binding-1',SourceArtifactId:'source-1',PlaceId:'place-1',FloorId:null,
        SourceAreaListID:1,SourceMappedinID:'area-1',VersionNo:1,IsCurrent:true,ReleaseState:'published'}],
        floors:[],occupancy:[]},aliases:[],operations:[],providerGenerations:[]
});

function fixture({activeReleaseId=RELEASE_ID,revision=7,live=snapshot(),stored=snapshot()}:
    {activeReleaseId?:string|null;revision?:number;live?:Snapshot;stored?:Snapshot}={}) {
    const release=buildRelease({releaseId:RELEASE_ID,siteId:'default',label:'Staging',
        createdAt:'2026-11-16T00:00:00.000Z',createdBy:'test',restoredFromReleaseId:null,snapshot:stored});
    const sections=[live.source,live.places,live.information,live.taxonomy.categories,live.taxonomy.subcategories,
        live.taxonomy.assignments,live.floors.registry,live.floors.translations,live.bindings.geometry,
        live.bindings.floors,live.bindings.occupancy,live.operations];
    const statements:string[]=[];
    let sectionIndex=0,commits=0,rollbacks=0;
    const tx={
        begin:async()=>{},commit:async()=>{commits++;},rollback:async()=>{rollbacks++;},
        request:()=>({input(_name:string,_type:unknown,_value:unknown){return this;},
            async query(statement:string) {
                statements.push(statement);
                if(statement.startsWith('SELECT DB_NAME()')) return {recordset:[{db:'MappedIn3DModels_STG',id:6,sourceId:5}]};
                if(statement.includes('sp_getapplock')) return {recordset:[{lockStatus:0}]};
                if(statement.includes('FROM dbo.MapReleaseChannels')) return {recordset:activeReleaseId===null?[]:
                    [{ActiveReleaseId:activeReleaseId,Revision:revision}]};
                if(statement.includes('FROM dbo.MapReleases WHERE ReleaseId')) return {recordset:[{
                    ReleaseId:release.releaseId,SiteId:release.siteId,Label:release.label,
                    CreatedBy:release.createdBy,RestoredFromReleaseId:null,
                    ManifestJson:JSON.stringify(release.manifest),ManifestSha256:release.manifestSha256,
                    SnapshotJson:JSON.stringify(release.snapshot)}]};
                if(statement.includes('FOR JSON PATH')) return {recordset:[{rowsJson:JSON.stringify(sections[sectionIndex++])}]};
                if(statement.startsWith('SELECT COUNT(*) AS total FROM dbo.AreaList')) return {recordset:[{total:live.places.length}]};
                throw new Error(`Unexpected SQL query: ${statement}`);
            }})
    };
    const pool={transaction:()=>tx} as any;
    const types={ISOLATION_LEVEL:{SERIALIZABLE:4},UniqueIdentifier:{},NVarChar:()=>({})} as any;
    return {service:createReleaseService(pool,types,{enabled:true}),statements,
        committed:()=>commits,rolledBack:()=>rollbacks,sectionsRead:()=>sectionIndex};
}

const params={siteId:'default',channelId:'staging',schemaVersion:'1',capability:'staging-content-reader-v1'};

test('schema2 reader accepts old/new releases while schema1 cannot consume dynamic profiles',async()=>{
    const v2={...params,schemaVersion:'2',capability:'staging-content-reader-v2'};
    assert.equal((await fixture().service.readActive(v2)).manifest.manifestSchemaVersion,1);
    const stored=snapshot();stored.placeProfiles={schemaVersion:1,registryRevision:1,
        registry:{locales:[],fields:[]},places:[]};
    assert.equal((await fixture({stored}).service.readActive(v2)).manifest.manifestSchemaVersion,2);
    await assert.rejects(fixture({stored}).service.readActive(params),(e:any)=>e.code==='UNSUPPORTED_CLIENT');
});

test('active channel reader pins assignment, immutable manifest and current safety overlay in one staging transaction',async()=>{
    const live=snapshot();live.operations=[{RestrictionId:'r1',PhysicalPlaceId:'place-1',IsActive:true}];
    const db=fixture({live});
    const result=await db.service.readActive(params);
    assert.deepEqual(result.assignment,{activeReleaseId:RELEASE_ID,revision:7});
    assert.equal(result.releaseId,RELEASE_ID);
    assert.equal(result.manifest.snapshotSha256,hashJson(result.snapshot));
    assert.equal(result.liveContext.sourceAuthorityEpoch,sourceAuthority(live));
    assert.deepEqual(result.liveContext.physicalRestrictions,live.operations);
    assert.equal(result.liveContext.safetyEpoch,hashJson(live.operations));
    assert.equal(result.liveContext.usable,true);
    assert.equal(result.liveContext.publicRuntime,false);
    assert.ok(Date.parse(result.leaseExpiresAt)>Date.now());
    assert.equal(db.committed(),1);assert.equal(db.rolledBack(),0);
    assert.ok(db.statements.findIndex(s=>s.includes('MapReleaseChannels'))<
        db.statements.findIndex(s=>s.includes('MapReleases WHERE ReleaseId')));
    assert.equal(db.sectionsRead(),12);
});

test('active reader fails closed if no assignment exists or authority drifted',async()=>{
    const empty=fixture({activeReleaseId:null});
    await assert.rejects(empty.service.readActive(params),(error:any)=>error.code==='NO_ACTIVE_RELEASE');
    assert.equal(empty.sectionsRead(),0);assert.equal(empty.rolledBack(),1);
    const live=snapshot();live.taxonomy.categories.push({CategoryID:20});
    const stale=fixture({live});
    await assert.rejects(stale.service.readActive(params),(error:any)=>error.code==='AUTHORITY_CHANGED');
    assert.equal(stale.committed(),0);assert.equal(stale.rolledBack(),1);
});

test('active reader refuses unsupported schema, public channel and unknown fields before SQL',async()=>{
    const db=fixture();
    for(const query of [{...params,schemaVersion:'2'},{...params,capability:'public-reader'},
        {...params,channelId:'production'},{...params,extra:'unexpected'}]) {
        await assert.rejects(db.service.readActive(query));
    }
    assert.equal(db.statements.length,0);
});
