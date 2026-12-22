import test from 'node:test';
import assert from 'node:assert/strict';
import {createPlaceContext} from '../src/ui/placeContext.js';

const obj=(name,latitude,id=name,floorId='GF')=>({name,id,floorId,center:{latitude,longitude:107}});
test('WC hints show same-floor landmarks without ordinals and ignore closer locations upstairs',()=>{
 const a=obj('WC',10,'a'), b=obj('WC',10.0001,'b'), c=obj('WC',10,'c','2F');
 const context=createPlaceContext([b,c,a,obj('Gate 4',10.0003),obj('Gate 5',10,'g5','2F')],o=>o.name);
 assert.equal(context.hint(a,'vn'),'Gần Gate 4');
 assert.equal(context.hint(b,'vn'),'Gần Gate 4');
 assert.equal(context.hint(b,'en'),'Near Gate 4');
 assert.ok(!context.hint(a,'vn').includes('Gate 5'));
 assert.equal(context.hint(c,'vn'),'');
});
test('add a distinct secondary landmark only for matching hints, independent of order',()=>{
 const a=obj('WC',10,'a'), b=obj('WC',10.0004,'b'), c=obj('WC',10.003,'c');
 const items=[a,b,c,obj('Lounge',10.0002),obj('A',9.9997),obj('B',10.0007),obj('C',10.0031),obj('D',10.0032)];
 for(const list of [items,items.slice().reverse()]){
  const context=createPlaceContext(list,o=>o.name);
  assert.equal(context.hint(a,'vn'),'Gần Lounge · A');
  assert.equal(context.hint(b,'en'),'Near Lounge · B');
  assert.equal(context.hint(c,'vn'),'Gần C');
 }
});
test('a repeated landmark can distinguish the closer WC, without a distant or upstairs hint',()=>{
 const a=obj('WC',10,'a'), b=obj('WC',10.0002,'b');
 const context=createPlaceContext([a,b,obj('Lounge',9.9998),obj('CIP',10.0003,'x'),
  obj('CIP',10.01,'y'),obj('Far',10.002),obj('Other',10,'o','2F')],o=>o.name);
 assert.equal(context.hint(a,'vn'),'Gần Lounge');
 assert.equal(context.hint(b,'vn'),'Gần Lounge · CIP');
});
test('Duplicate places without nearby landmarks have empty hints',()=>{
 const a=obj('WC',10,'a'), b=obj('WC',10.0001,'b');
 const context=createPlaceContext([a,b],o=>o.name);
 assert.equal(context.hint(a,'vn'),'');
 assert.equal(context.hint(b,'en'),'');
});
