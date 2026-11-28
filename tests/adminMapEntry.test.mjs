import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveMapAdminEntry } from '../src/admin/mapAdminEntry.js';

test('admin map and legacy admin=true do not auto-open the location editor', () => {
  assert.equal(resolveMapAdminEntry('?admin=true').action, null);
  assert.equal(resolveMapAdminEntry('?lang=vn').action, null);
  assert.equal(resolveMapAdminEntry('?id=s_01').action, null);
});

test('explicit edit action requires a valid mappedin ID', () => {
  assert.deepEqual(resolveMapAdminEntry('?action=edit-location&mappedinId=s_01'), { action: 'edit-location', mappedinId: 's_01' });
  assert.equal(resolveMapAdminEntry('?action=edit-location&id=').action, null);
  assert.equal(resolveMapAdminEntry('?action=edit-location&id=%20%20').action, null);
  assert.equal(resolveMapAdminEntry('?action=edit-location&id=' + 'a'.repeat(101)).action, null);
});
