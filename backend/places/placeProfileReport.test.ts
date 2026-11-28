import test from 'node:test';
import assert from 'node:assert/strict';
function api():any {let result:any={};try{result=require('./placeProfileReport');}catch(e:any){if(e.code!=='MODULE_NOT_FOUND')throw e;}
    assert.equal(typeof result.buildPlaceProfileReport,'function','Completeness/draft report must exist');return result;}
function model():any{return require('./placeProfileRegistryModel');}
test('report distinguishes required completeness, draft, source drift and ambiguity without reclassifying category/floor',()=>{
    const {buildPlaceProfileReport}=api(),m=model();
    const {hashPlaceContent,projectPlaceContent}=require('./placeContentModel');
    const registry=structuredClone(m.DEFAULT_PLACE_PROFILE_REGISTRY);
    registry.fields=[{id:'capacity',label:'Capacity',type:'number',required:true,min:0}];
    const source={VN:'Khu A',Phone:null};
    const row={PlaceId:'place-a',...source,Revision:1,BaseContentHash:hashPlaceContent(projectPlaceContent(source)),
        OverridesJson:'{}',ExtendedJson:JSON.stringify({locales:{},custom:{capacity:0}})};
    const rows=[row,{PlaceId:'place-b',VN:'Khu B',Revision:null},
        {...row,PlaceId:'place-c',BaseContentHash:'0'.repeat(64)},
        {...row,PlaceId:'duplicate'}, {...row,PlaceId:'duplicate'}];
    const result=buildPlaceProfileReport(rows,registry,3,{sourceKey:'legacy-import:v1'});
    assert.equal(result.total,4);assert.equal(result.registryRevision,3);
    assert.equal(result.items.find((v:any)=>v.placeId==='place-a').status,'complete');
    assert.ok(result.items.find((v:any)=>v.placeId==='place-b').completeness.missing.includes('custom.capacity'));
    assert.equal(result.items.find((v:any)=>v.placeId==='place-c').status,'conflict');
    assert.equal(result.items.find((v:any)=>v.placeId==='duplicate').status,'conflict');
    assert.equal(result.items.find((v:any)=>v.placeId==='place-a').hasDraft,true);
    assert.equal(result.items.find((v:any)=>v.placeId==='place-b').hasDraft,false);
    assert.equal(Object.prototype.hasOwnProperty.call(result.items[0],'floorId'),false);
});
test('report filters and paginates AFTER completeness evaluation; unknown filters fail closed',()=>{
    const {buildPlaceProfileReport}=api(),m=model(),registry=m.DEFAULT_PLACE_PROFILE_REGISTRY;
    const rows=[{PlaceId:'a',VN:'a',Revision:null},{PlaceId:'b',VN:'b',Revision:null}];
    assert.equal(buildPlaceProfileReport(rows,registry,1,{sourceKey:'legacy-import:v1',q:'b',pageSize:'1'}).items[0].placeId,'b');
    for(const query of [{sourceKey:'other'},{state:'guess'},{pageSize:'1000'},{page:'0'},{q:['a']}])
        assert.throws(()=>buildPlaceProfileReport(rows,registry,1,{sourceKey:'legacy-import:v1',...query}));
});
