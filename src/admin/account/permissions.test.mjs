import test from 'node:test';
import assert from 'node:assert/strict';
import { can, canManageAccounts, panelAllowed, permissionMatrix } from './permissions.js';
const operator = permissions => ({authenticated:true,role:'operator',authMode:'database',permissions,mustChangePassword:false});
test('writes require view and every explicitly requested action', () => {
  assert.equal(can(operator(['kiosks:edit']), 'kiosks', 'edit'), false);
  assert.equal(can(operator(['kiosks:view','kiosks:edit']), 'kiosks', 'create','edit'), false);
  assert.equal(can(operator(['kiosks:view','kiosks:create','kiosks:edit']), 'kiosks','create','edit'), true);
  assert.equal(can(operator(['locations:view','locations:edit']), 'locations','edit'), false);
});
test('forced password and missing permissions deny features', () => {
  assert.equal(can({...operator(['places:view']),mustChangePassword:true},'places'),false);
  assert.equal(can(operator(null),'places'),false);
  assert.equal(canManageAccounts(operator([])),false);
  assert.equal(canManageAccounts({...operator(null),role:'admin'}),true);
});
test('v3 panels use their own feature and admin-only fixtures are excluded', () => {
  const s=operator(['services:view','bookings:view']);
  assert.equal(panelAllowed(s,'service'),true);
  assert.equal(panelAllowed(s,'bookings'),true);
  assert.equal(panelAllowed(s,'places'),false);
  assert.equal(panelAllowed(s,'trial'),false);
  assert.deepEqual(permissionMatrix.bookings,['view']);
});
