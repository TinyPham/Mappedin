import test from 'node:test';
import assert from 'node:assert/strict';
import {buildShortcuts} from '../src/ui/mapShortcuts.js';

const tree=[{id:8,vn:'Ăn uống',en:'Dining',subcategories:[
  {id:164,vn:'Cà phê',en:'Coffee',icon:'cup.png'},{id:180,vn:'Nhà hàng'},{id:123,vn:'Trống'}
]}];
const rows=[{MappedinID:'A',SubCategoryID:164},{MappedinID:'B',SubCategoryID:'180'}];
test('order, translation, nested assignments, duplicates and missing assignments',()=>{
  const items=buildShortcuts(['sub:164','sub:123','cat:8','sub:999'],tree,[...rows,...rows],'en');
  assert.deepEqual(items.map(i=>i.label),['Coffee','Dining']);
  assert.deepEqual([...items[0].ids],['A']);
  assert.equal(items[0].icon,'cup.png');
  assert.deepEqual([...items[1].ids],['A','B']);
  assert.deepEqual(buildShortcuts([],tree,rows,'vn'),[]);
  assert.equal(buildShortcuts(['cat:8'],tree,rows,'ja')[0].label,'Ăn uống');
});
