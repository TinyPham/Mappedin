import {validLegend} from './mapLegend';
import {canAccessPortal} from './auth/portalPermissions';
import test from 'node:test';
import assert from 'node:assert/strict';

test('legend settings accept only known groups and integer revisions',()=>{
  assert(validLegend({revision:3,hidden:['retail','utility']}));
  assert(validLegend({revision:0,hidden:[]}));
  for(const hidden of [null,['constructor'],['x'],['gate','gate'],['__proto__'],[0]])
    assert(!validLegend({revision:1,hidden}));
  assert(!validLegend({revision:-1,hidden:[]}));
});
test('legend visibility changes require floor edit permission',()=>{
  const url='/api/admin/map-legend';
  assert(!canAccessPortal('GET',url,['kiosks:view']));
  assert(canAccessPortal('GET',url,['floors:view']));
  assert(!canAccessPortal('PUT',url,['floors:view']));
  assert(canAccessPortal('PUT',url,['floors:view','floors:edit']));
});
