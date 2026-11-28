import assert from 'node:assert/strict';
import test from 'node:test';
import {buildPlaces, resolvePlaceLink, snapshotDigest, validateProfile} from './model';

const one='00000000-0000-4000-8000-000000000001';
const two='00000000-0000-4000-8000-000000000002';
const three='00000000-0000-4000-8000-000000000003';
const legacy=(id:string,name:string)=>({id,name,mappedinId:'shared',floorId:null,legacyAreaId:id===one?1:2});

test('keeps duplicate geometry identities independently editable and publishable',()=>{
    const places=buildPlaces([legacy(one,'Cửa ra vào sảnh A1'),legacy(two,'Cửa vào sảnh A2')], [
        {id:one,revision:1,value:validateProfile({names:{vi:'Cửa A1 mới'}})},
        {id:three,revision:1,value:validateProfile({names:{vi:'Cửa hàng chưa gắn bản đồ'},type:'shop'})}
    ]);
    assert.deepEqual(places.map(place=>[place.id,place.names.vi,place.canNavigate]),[
        [one,'Cửa A1 mới',false],[two,'Cửa vào sảnh A2',false],[three,'Cửa hàng chưa gắn bản đồ',false]
    ]);
    assert.equal(resolvePlaceLink(places,'shared').state,'ambiguous');
    assert.equal(resolvePlaceLink(places,three).state,'resolved');
    assert.equal(resolvePlaceLink(places,'missing').state,'missing');
});

test('hashes objects consistently while binding the manifest to order and content',()=>{
    assert.equal(snapshotDigest({b:1,a:[2,3]}),snapshotDigest({a:[2,3],b:1}));
    assert.notEqual(snapshotDigest({a:[2,3]}),snapshotDigest({a:[3,2]}));
});

test('rejects unknown profile fields and distinguishes a clear from an omitted field',()=>{
    assert.throws(()=>validateProfile({unexpected:true}));
    const [cleared]=buildPlaces([{...legacy(one,'Cửa'),phone:'01234'}],[
        {id:one,revision:1,value:validateProfile({phone:null})}
    ]);
    assert.equal(cleared.phone,null);
    assert.equal(cleared.names.vi,'Cửa');
});
