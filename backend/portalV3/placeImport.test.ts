import assert from 'node:assert/strict';
import test from 'node:test';
import {parsePlaceImport} from './placeImport';

const id='00000000-0000-4000-8000-000000000001';

test('reads BOM, UTF-8, RFC CSV quotes and sparse fields',()=>{
    const data=parsePlaceImport(`\uFEFFplace_id,name_vi,description_vi,phone\r\n${id},"Cửa, A1","Dòng 1\nDòng ""2""",#CLEAR\r\n`);
    assert.deepEqual(data,[{line:2,placeId:id,patch:{names:{vi:'Cửa, A1'},descriptions:{vi:'Dòng 1\nDòng "2"'},phone:null}}]);
});

test('blank identity creates a place, blank field leaves the draft intact',()=>{
    assert.deepEqual(parsePlaceImport('place_id,name_vi,description_en\n,Quầy mới,\n'),[
        {line:2,placeId:null,patch:{names:{vi:'Quầy mới'}}}
    ]);
});

test('rejects unsupported columns, ambiguous identifiers and repeated updates',()=>{
    for(const input of ['mappedin_id,name_vi\nshared,New','place_id,name_vi\nabc,New',
        `place_id,name_vi\n${id},First\n${id},Second`,'place_id,name_vi\n,"unclosed']) {
        assert.throws(()=>parsePlaceImport(input));
    }
});
