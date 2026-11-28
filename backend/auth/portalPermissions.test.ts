import assert from 'node:assert/strict';
import {test} from 'node:test';
import {canAccessPortal, validatePermissions, scopedInitialData} from './portalPermissions';

test('rejects unknown, duplicate and writes without view',()=>{
    for(const value of [null,['x:view'],['kiosks:view','kiosks:view'],['services:delete'],['dashboard:edit']])
        assert.throws(()=>validatePermissions(value));
    assert.deepEqual(validatePermissions(['services:view','services:create']),['services:view','services:create']);
});
test('operator grants are exact and separate viewing, editing and approval',()=>{
    const view=['places:view','services:view','releases:view'];
    assert.equal(canAccessPortal('GET','/api/admin/v3/places/123',view),true);
    assert.equal(canAccessPortal('POST','/api/admin/v3/entities/place',view),false);
    assert.equal(canAccessPortal('GET','/api/admin/v3/providers',view),false);
    assert.equal(canAccessPortal('POST','/api/admin/v3/releases/123/publish',[...view,'releases:create']),false);
    assert.equal(canAccessPortal('POST','/api/admin/v3/releases/123/publish',[...view,'releases:approve']),true);
    assert.equal(canAccessPortal('POST','/api/admin/v3/service-templates/123/archive',[...view,'services:delete']),true);
    assert.equal(canAccessPortal('GET','/api/auth/users',view),false);
    assert.equal(canAccessPortal('GET','/api/admin/v3/places/123/unknown',view),false);
    assert.equal(canAccessPortal('POST','/api/admin/v3/entities/service',[...view,'services:create']),true);
    assert.equal(canAccessPortal('POST','/api/admin/v3/entities/service',[...view,'services:edit']),true);
    assert.equal(canAccessPortal('POST','/api/admin/v3/entities/service',[...view,'services:create','services:edit']),true);
});
test('bootstrap contains only authorized business data',()=>{
    const result=scopedInitialData({languages:[1],categories:[2],locations:{x:3},floors:[4],areaColors:[5]},['categories:view']);
    assert.deepEqual(result.locations,{});
    assert.deepEqual(result.categories,[2]);
    assert.deepEqual(result.floors,[]);
    assert.deepEqual(result.areaColors,[]);
});
