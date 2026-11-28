import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

function load(name) {
  const directory = name === 'databasePolicy' ? 'portalV3' : 'places';
  const source = readFileSync(new URL(`../backend/${directory}/${name}.ts`, import.meta.url), 'utf8');
  const js = ts.transpileModule(source, {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
  const module = {exports:{}};
  new Function('require','module','exports', js)((path) => {
    if (path === '../portalV3/databasePolicy') return load('databasePolicy');
    assert.equal(path, './placeRepository');
    return load('placeRepository');
  }, module, module.exports);
  return module.exports;
}
const {validatePlaceListQuery, listPlaceInventory} = load('placeInventory');
const types = {NVarChar: n => n, Int:'int'};

test('inventory validates explicit scope, bounded pages and filters before SQL', () => {
  assert.deepEqual(validatePlaceListQuery({sourceKey:'legacy-import:v1'}), {
    sourceKey:'legacy-import:v1',page:1,pageSize:25,q:'',floor:'',category:'',identityKind:'',lifecycle:''
  });
  for (const query of [
    {}, {sourceKey:'latest'}, {page:'0'}, {pageSize:'101'}, {page:'1.5'},
    {page:['1','2']}, {q:'a'.repeat(201)}, {identityKind:'guessed'}, {category:'1 OR 1=1'},
    {floor:['GF','3F']}, {lifecycle:'approved'}
  ]) assert.throws(() => validatePlaceListQuery({sourceKey:'legacy-import:v1',...query,
    ...(Object.keys(query).length === 0 ? {sourceKey:undefined}: {})}), error => error.status === 400);
});

function fakePool(identity, result) {
  const calls=[];
  return {calls,request() {
    const inputs={};
    return {input(name,type,value) { inputs[name]=value;return this; }, async query(text) {
      calls.push({text,inputs});
      return calls.length === 1 ? {recordset:[identity]} : result;
    }};
  }};
}

test('inventory refuses source/Production before reading Place or category tables', async () => {
  for (const identity of [
    {databaseName:'MappedIn3DModels',databaseId:5,sourceId:5},
    {databaseName:'Production',databaseId:7,sourceId:5},
    {databaseName:'MappedIn3DModels_STG',databaseId:5,sourceId:5}
  ]) {
    const db=fakePool(identity);
    await assert.rejects(listPlaceInventory(db,types,{sourceKey:'legacy-import:v1'}), e=>e.code==='STAGING_ONLY');
    assert.equal(db.calls.length,1);
  }
});

test('inventory preserves duplicate IDs as separate stable Places and optional category/floor values', async () => {
  const db=fakePool({databaseName:'MappedIn3DModels_STG',databaseId:13,sourceId:5},{recordsets:[
    [{Total:2}],
    [
      {PlaceId:'stable-A',AreaListID:100,MappedinID:'same-id',NameVi:'Đường công vụ',SourceFloorKey:'GF',StableFloorId:'floor-gf',CategoryJson:'[{"SubCategoryID":7},{"SubCategoryID":9}]',IdentityKind:'legacy_unknown',Lifecycle:'published'},
      {PlaceId:'stable-B',AreaListID:102,MappedinID:'same-id',NameVi:null,SourceFloorKey:null,StableFloorId:null,CategoryJson:'[]',IdentityKind:'legacy_unknown',Lifecycle:'published'}
    ], [{FloorKey:'GF'},{FloorKey:'3F'}]
  ]});
  const result=await listPlaceInventory(db,types,{sourceKey:'legacy-import:v1',q:'%[Gate]_',pageSize:'10'});
  assert.equal(result.total,2);
  assert.equal(result.editable,false);
  assert.equal(result.readMode,'legacy-authoritative');
  assert.deepEqual(result.items.map(p=>p.placeId),['stable-A','stable-B']);
  assert.deepEqual(result.items[0].categoryIds,[7,9]);
  assert.equal(result.items[1].name,null);
  assert.equal(result.items[1].floor.sourceFloorKey,null);
  assert.deepEqual(result.items[1].categoryIds,[]);
  assert.equal(result.items[1].categoryState,'optional');
  assert.deepEqual(result.floorKeys,['GF','3F']);
  assert.equal(db.calls[1].inputs.search,'%~%~[Gate]~_%');
  assert.equal(db.calls[1].inputs.offset,0);
  assert.equal(db.calls[1].inputs.pageSize,10);
  assert.doesNotMatch(db.calls[1].text,/\b(?:INSERT|UPDATE|DELETE|MERGE|ALTER|CREATE)\b/i);
});
