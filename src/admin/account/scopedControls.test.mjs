import test from 'node:test';
import assert from 'node:assert/strict';
import { canManageAccounts, panelAllowed } from './permissions.js';
import { controlAllowed } from './scopedControls.js';
const operator = (...permissions) => ({authenticated:true,role:'operator',authMode:'database',permissions});
const admin = {authenticated:true,role:'admin',authMode:'database',permissions:null};
test('account manager respects host opt-out independently of admin features',()=>{
  assert.equal(canManageAccounts({...admin,accountManagement:false}),false);
  assert.equal(canManageAccounts({...admin,accountManagement:true}),true);
  assert.equal(canManageAccounts({...operator(),accountManagement:true}),false);
  assert.equal(panelAllowed({...admin,accountManagement:false},'metrics'),true);
});
test('scoped controls require the exact grants for writes and previews',()=>{
  const read=operator('assets:view','models:view','kiosks:view','services:view');
  assert.equal(controlAllowed(read,'asset-library-upload'),false);
  assert.equal(controlAllowed(read,'asset-library-approve'),false);
  assert.equal(controlAllowed(read,'release-preview-adopt'),false);
  assert.equal(controlAllowed(operator('assets:view','assets:approve'),'asset-library-approve'),true);
  assert.equal(controlAllowed(operator('kiosks:view','kiosks:create'),'kiosk-save'),false);
  assert.equal(controlAllowed(operator('services:view','services:create'),'','service','Lưu bản nháp'),false);
  assert.equal(controlAllowed(operator('services:view','services:delete'),'','service','Lưu trữ mẫu'),true);
  assert.equal(controlAllowed(operator('campaigns:view','campaigns:edit'),'','campaign','Gỡ khỏi các kênh'),true);
  assert.equal(controlAllowed(operator('places:view'),'','places','Xem trước tệp'),false);
  assert.equal(controlAllowed(operator('dashboard:view'),'','metrics','Áp dụng bộ lọc'),true);
});
test('forced password and admin-only preview gates',()=>{
  assert.equal(controlAllowed({...admin,mustChangePassword:true},'asset-library-approve'),false);
  assert.equal(controlAllowed(admin,'release-preview-adopt'),true);
  assert.equal(controlAllowed(operator('releases:view','releases:approve'),'release-preview-adopt'),false);
  assert.equal(panelAllowed(operator('dashboard:view'),'metrics'),true);
});

test('explicit new, append and restore controls require the matching operation',()=>{
  for(const [feature,createIds,editIds] of [
    ['kiosks',['kiosk-new'],[]],
    ['assets',[],['asset-library-append']],
    ['models',['model-assets-upload-new','model-templates-new'],['model-assets-upload-revision','model-templates-restore']]
  ]) {
    const creator=operator(feature+':view',feature+':create');
    const editor=operator(feature+':view',feature+':edit');
    for(const id of createIds) {
      assert.equal(controlAllowed(creator,id),true,id);
      assert.equal(controlAllowed(editor,id),false,id);
    }
    for(const id of editIds) {
      assert.equal(controlAllowed(creator,id),false,id);
      assert.equal(controlAllowed(editor,id),true,id);
    }
  }
});

test('shared kiosk, upload and model template forms follow their selected operation',()=>{
  for(const [feature,ids] of [
    ['kiosks',['kiosk-save','kiosk-admin-form']],
    ['assets',['asset-library-upload','asset-library-upload-form']],
    ['models',['model-templates-form','model-templates-preview','model-templates-apply']]
  ]) {
    for(const id of ids) {
      const creator=operator(feature+':view',feature+':create');
      const editor=operator(feature+':view',feature+':edit');
      assert.equal(controlAllowed(creator,id,'','',{action:'create'}),true,id);
      assert.equal(controlAllowed(editor,id,'','',{action:'create'}),false,id);
      assert.equal(controlAllowed(editor,id,'','',{action:'edit'}),true,id);
      assert.equal(controlAllowed(creator,id,'','',{action:'edit'}),false,id);
      assert.equal(controlAllowed(operator(feature+':view'),id,'','',{action:'edit'}),false,id);
    }
  }
});

test('asset retry requires the permission used by the pending write',()=>{
  for(const action of ['create','edit','approve']) {
    const session=operator('assets:view','assets:'+action);
    for(const pending of ['create','edit','approve',undefined]) {
      assert.equal(controlAllowed(session,'asset-library-retry','','',{action:pending}),pending===action);
    }
  }
});

test('approval reads and service template actions keep distinct grants',()=>{
  for(const id of ['approval-preview','approval-audit']) {
    assert.equal(controlAllowed(operator('approvals:view'),id),true);
    assert.equal(controlAllowed(operator('releases:view'),id),false);
  }
  for(const label of ['Lưu mẫu','Điền từ mẫu có sẵn','Kiểm tra và xem trước']) {
    const creator=operator('services:view','services:create');
    const editor=operator('services:view','services:edit');
    assert.equal(controlAllowed(creator,'','service',label,{action:'create'}),true,label);
    assert.equal(controlAllowed(editor,'','service',label,{action:'create'}),false,label);
    assert.equal(controlAllowed(editor,'','service',label,{action:'edit'}),true,label);
    assert.equal(controlAllowed(creator,'','service',label,{action:'edit'}),false,label);
  }
});

test('commerce shared save needs its selected operation and the place picker',()=>{
  for(const [panel,feature] of [['partner','partners'],['campaign','campaigns'],['service','services']]) {
    const creator=operator(feature+':view',feature+':create','places:view');
    const editor=operator(feature+':view',feature+':edit','places:view');
    assert.equal(controlAllowed(creator,'',panel,'Lưu bản nháp',{action:'create'}),true,panel);
    assert.equal(controlAllowed(editor,'',panel,'Lưu bản nháp',{action:'create'}),false,panel);
    assert.equal(controlAllowed(editor,'',panel,'Lưu bản nháp',{action:'edit'}),true,panel);
    assert.equal(controlAllowed(creator,'',panel,'Lưu bản nháp',{action:'edit'}),false,panel);
    assert.equal(controlAllowed(creator,'',panel,'Chỉnh sửa'),true,panel);
    assert.equal(controlAllowed(operator(feature+':view',feature+':create'),'',panel,'Lưu bản nháp',{action:'create'}),false,panel);
  }
  const create=operator('places:view','places:create','runtime-settings:view');
  const edit=operator('places:view','places:edit','runtime-settings:view');
  assert.equal(controlAllowed(create,'','places','Thêm địa điểm'),true);
  assert.equal(controlAllowed(edit,'','places','Thêm địa điểm'),false);
  assert.equal(controlAllowed(edit,'','places','Sửa hồ sơ'),true);
  assert.equal(controlAllowed(edit,'','places','Lưu bản nháp',{action:'edit'}),true);
  assert.equal(controlAllowed(operator('places:view','places:edit'),'','places','Lưu bản nháp',{action:'edit'}),false);
});

test('provider save uses the selected profile operation and mapping remains edit-only',()=>{
  const creator=operator('integrations:view','integrations:create');
  const editor=operator('integrations:view','integrations:edit');
  assert.equal(controlAllowed(creator,'','providers','Lưu cấu hình',{action:'create'}),true);
  assert.equal(controlAllowed(editor,'','providers','Lưu cấu hình',{action:'create'}),false);
  assert.equal(controlAllowed(editor,'','providers','Lưu cấu hình',{action:'edit'}),true);
  assert.equal(controlAllowed(creator,'','providers','Lưu cấu hình',{action:'edit'}),false);
  assert.equal(controlAllowed(editor,'','providers','Xem trước mapping'),true);
  assert.equal(controlAllowed(creator,'','providers','Xem trước mapping'),false);
});

test('place import can preview a single-kind CSV with its write grant',()=>{
  for(const label of ['Xem trước tệp','Áp dụng vào bản nháp']) {
    assert.equal(controlAllowed(operator('places:view','places:create'),'','places',label),true);
    assert.equal(controlAllowed(operator('places:view','places:edit'),'','places',label),true);
    assert.equal(controlAllowed(operator('places:view'),'','places',label),false);
  }
});

test('gallery writes require permission for the place action and the actual asset action',()=>{
  const place=['places:view','places:edit','runtime-settings:view','assets:view'];
  assert.equal(controlAllowed(operator(...place,'assets:create'),'','places','Tải ảnh lên',{action:'edit'}),true);
  assert.equal(controlAllowed(operator(...place,'assets:edit'),'','places','Tải ảnh lên',{action:'edit'}),false);
  assert.equal(controlAllowed(operator(...place,'assets:create'),'','places','Tải ảnh lên',{action:'create'}),false);
  assert.equal(controlAllowed(operator(...place,'assets:approve'),'','places','Duyệt ảnh',{action:'edit'}),true);
  assert.equal(controlAllowed(operator(...place,'assets:approve'),'','places','Thử lại',{action:'edit',assetAction:'create'}),false);
  assert.equal(controlAllowed(operator(...place,'assets:approve'),'','places','Thử lại',{action:'edit',assetAction:'approve'}),true);
});
