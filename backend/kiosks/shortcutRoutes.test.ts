import assert from 'node:assert/strict';
import test from 'node:test';
import {canAccessPortal} from '../auth/portalPermissions';
import {parseShortcuts, resolveShortcuts} from './shortcutRoutes';

const tree=[{id:8,subcategories:[{id:164},{id:180},{id:175},{id:161}]}];
const devices=[{kioskId:'A-1'},{kioskId:'A-2'}];
const items=[{key:'cat:8',enabled:true}];
const group={name:'Check-in',kiosks:['a-1'],items:[{key:'sub:164',enabled:false},{key:'sub:180',enabled:true}]};
const input={revision:0,items,groups:[group]};

test('explicit empty group hides shortcuts, unassigned kiosks follow web',()=>{
  const config=parseShortcuts(input,tree,devices);
  assert.deepEqual(resolveShortcuts(config,'a-1'),['sub:180']);
  assert.deepEqual(resolveShortcuts(config,'A-2'),['cat:8']);
  config.groups[0].items=[];
  assert.deepEqual(resolveShortcuts(config,'A-1'),[]);
  assert.deepEqual(resolveShortcuts(config),['cat:8']);
});
test('rejects conflicting assignments, missing categories and invalid input',()=>{
  for(const override of [
    {groups:[group,{...group,name:'A',kiosks:['A-1']}]},
    {groups:[group,{...group,name:' check-in ',kiosks:[]}]},
    {groups:[{...group,kiosks:['A-3']}]},
    {items:[...items,...items]}, {items:[{key:'sub:99',enabled:true}]},
    {items:[{key:'cat:8',enabled:'false'}]}, {revision:-1},
    {items:[...items,...tree[0].subcategories.map(s=>({key:'sub:'+s.id,enabled:true}))]}
  ])assert.throws(()=>parseShortcuts({...input,...override},tree,devices));
});
test('portal requires kiosk edit to save and view to read',()=>{
  const url='/api/admin/map-shortcuts';
  assert(!canAccessPortal('GET',url,['categories:view']));
  assert(canAccessPortal('GET',url,['kiosks:view']));
  assert(!canAccessPortal('PUT',url,['kiosks:view','kiosks:create']));
  assert(canAccessPortal('PUT',url,['kiosks:view','kiosks:edit']));
});
