import test from 'node:test';
import assert from 'node:assert/strict';

const releaseId='860d433e-71f0-49fc-af88-5befe3b4edc4';
const sourceId='5dbf16e7-8daa-4aba-b4b8-213ea8191aca';
const first='6727351b-45d5-43f1-991b-8151714ec9a1';
const second='45922629-e319-4596-a2b0-b2ef3a557a9a';
const floor='ca4ed97b-3fef-4a00-aa41-944290214053';
const hash='b'.repeat(64);
const sourceKey='legacy-import:v1';

function fixture(secondKey='old-link') {
    return {
        releaseId,manifestSha256:hash,
        manifest:{mapArtifact:{id:sourceId,sourceKey}},
        snapshot:{
            places:[
                {PlaceId:first,LegacyAreaListID:12,VN:'Phòng A',IdentityKind:'physical',Lifecycle:'published',Phone:'private-field',FloorID:'wrong-floor'},
                {PlaceId:second,LegacyAreaListID:13,VN:'Phòng A',IdentityKind:'legacy_unknown',Lifecycle:'published'}
            ],
            bindings:{geometry:[
                {PlaceId:first,SourceArtifactId:sourceId,SourceMappedinID:'old-link',FloorId:floor,IsCurrent:true,ReleaseState:'published'},
                {PlaceId:second,SourceArtifactId:sourceId,SourceMappedinID:secondKey,FloorId:null,IsCurrent:true,ReleaseState:'published'}
            ]},
            floors:{registry:[{FloorId:floor.toUpperCase(),LegacyFloorKey:'L2'}]}
        }
    };
}

test('WP08 old link review uses the selected release, preserves ambiguity and projects floor/identity only',()=>{
    const {buildLegacyLinkReview,validateLegacyLinkQuery}=require('./legacyLinkReview');
    const query=validateLegacyLinkQuery({sourceKey,expectedManifestSha256:hash,mappedinId:'old-link'});
    const old=buildLegacyLinkReview(fixture(),query);
    assert.equal(old.status,'ambiguous');
    assert.deepEqual(old.candidates.map(candidate=>candidate.placeId).sort(),[first,second].sort());
    assert.equal(old.candidates.find(candidate=>candidate.placeId===first).floorKey,'L2');
    assert.equal(old.candidates.find(candidate=>candidate.placeId===second).floorKey,null);
    assert.equal(old.navigationAllowed,false);
    assert.equal(old.readOnly,true);
    assert.equal(old.releaseId,releaseId);
    assert.doesNotMatch(JSON.stringify(old),/private-field|wrong-floor/);
    const next={...fixture('different-key'),releaseId:'71e3db31-49a6-4027-a0a1-82af0f2551a9'};
    const unique=buildLegacyLinkReview(next,query);
    assert.equal(unique.releaseId,next.releaseId);
    assert.equal(unique.status,'unique');
    assert.deepEqual(unique.candidates.map(candidate=>candidate.placeId),[first]);
    assert.equal(buildLegacyLinkReview(fixture(),
        {...query,mappedinId:'unknown-shape'}).status,'missing');
});

test('WP08 old link review refuses other sources, malformed requests and stale manifest evidence',()=>{
    const {buildLegacyLinkReview,validateLegacyLinkQuery}=require('./legacyLinkReview');
    const base={sourceKey,expectedManifestSha256:hash,mappedinId:'old-link'};
    for(const bad of [{...base,sourceKey:'other'}, {...base,mappedinId:['old-link']},
        {...base,expectedManifestSha256:'invalid'}, {...base,latest:true}]){
        assert.throws(()=>validateLegacyLinkQuery(bad),{status:400});
    }
    assert.throws(()=>buildLegacyLinkReview(fixture(),{...base,expectedManifestSha256:'0'.repeat(64)}),
        {status:409,code:'STALE_RELEASE_MANIFEST'});
    const foreign=fixture();
    foreign.snapshot.bindings.geometry[1].SourceArtifactId='another-source';
    assert.equal(buildLegacyLinkReview(foreign,base).status,'unique');
});
