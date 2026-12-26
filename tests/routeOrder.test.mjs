import test from 'node:test';
import assert from 'node:assert/strict';
import {compareRoutes} from '../src/navigation/searchRouteMetrics.js';
import {connectionKind,createInstructionFormatter} from '../src/navigation/navigationInstructionRules.js';
const row=(name,seconds,metres)=>({name,result:seconds==null?null:{seconds,metres}});
test('fastest first, then shorter, with missing routes last',()=>{
 const list=[row('WC',null),row('WC',90,80),row('WC',60,100),row('WC',60,85)];
 assert.deepEqual(list.sort(compareRoutes('WC')).map(x=>x.result?.metres),[85,100,80,undefined]);
});
test('exact identifiers win over faster partial matches but cannot promote a failed route',()=>{
 const list=[row('B250',10,12),row('B25',88,92),row('B25',null)];
 assert.deepEqual(list.sort(compareRoutes('b 25')).map(x=>x.result?.seconds),[88,10,undefined]);
});
test('explicit escalator name overrides generic SDK stairs and blank stairs are never called escalators',()=>{
 assert.equal(connectionKind({type:'stairs',name:'Thang cuốn'}),'escalator');
 assert.equal(connectionKind({type:'stairs'}),'stairs');
 assert.equal(connectionKind({type:'elevator'}),'elevator');
 assert.equal(connectionKind({type:'other'}),'connection');
 const text=createInstructionFormatter({}).format({action:{type:'ENTER',connection:{type:'stairs'}}});
 assert.match(text,/cau thang bo/i);
});
