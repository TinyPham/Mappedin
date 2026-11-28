import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toLocationEditor, diffLocationEditor, locationSearchScore, applyPlaceContent, toPlaceContentChanges } from '../src/admin/locations/locationAdapter.js';

test('location search matches accent-insensitive unordered terms and exact gate codes', () => {
  const location = { mappedinId: 'e_526ae0f4146d9a93', names: {vn: 'Cửa ra vào sảnh A1', en: 'Entrance A1'} };
  for (const query of ['A1', 'Cửa ra A1', 'Cửa vào A1', 'cửa vào sảnh A1', 'A1 cua sanh', '  CỬA   A1 ', 'Entrance A1', 'e_526ae0', 'e_526ae0f4146d9a93']) {
    assert.ok(locationSearchScore(location, query) > 0, query);
  }
  for (const query of ['A10', 'A2', 'cửa B1', 'không tồn tại']) {
    assert.equal(locationSearchScore(location, query), -1, query);
  }
  assert.equal(locationSearchScore({names:{vn:'Cửa A10'}}, 'A1'), -1);
  assert.equal(locationSearchScore(location, ''), 0);
  assert.ok(locationSearchScore(location, 'Cửa ra vào sảnh A1') > locationSearchScore(location, 'Cửa A1'));
});

test('location editor accepts a contract with translations and preserves all five languages', () => {
  const translations = Object.fromEntries(['vn', 'en', 'zh', 'ja', 'ko'].map(lang => [lang, {
    name: `name-${lang}`, description: `description-${lang}`, locationDetail: `detail-${lang}`
  }]));
  const editor = toLocationEditor({ mappedinId: 's_test', revision: 'rev', translations, image: '/pic.png', hours: '24/7' });
  assert.deepEqual(editor.translations, translations);
  assert.equal(editor.image, '/pic.png');
  assert.equal(editor.hours, '24/7');
  assert.deepEqual(diffLocationEditor(editor, structuredClone(editor)), {});
});

test('canonical names, descriptions and location details take precedence over legacy translations', () => {
  const editor = toLocationEditor({
    names: { vn: null, en: 'English' },
    descriptions: { vi: 'Mô tả chính xác' },
    locationDetail: { vn: 'Tầng 3' },
    translations: { vn: { name: 'STALE', description: 'STALE', locationDetail: 'STALE' } }
  });
  assert.equal(editor.translations.vn.name, '');
  assert.equal(editor.translations.vn.description, 'Mô tả chính xác');
  assert.equal(editor.translations.vn.locationDetail, 'Tầng 3');
  assert.equal(editor.translations.en.name, 'English');
  assert.deepEqual(diffLocationEditor(editor, { ...editor, phone: '0901234567' }), { phone: '0901234567' });
});

test('versioned Place projection clears source values and maps sparse edits for all five locales', () => {
  const keys=['VN','EN','ZH','JA','KO'];
  const effective={Phone:null,OpeningHours:null};
  for(const key of keys) {
    effective[key]=`name-${key}`;
    effective[`Information${key==='VN'?'VI':key}`]=`description-${key}`;
    effective[`LocationDetail_${key}`]=`detail-${key}`;
  }
  const before=applyPlaceContent({mappedinId:'duplicate',phone:'source',hours:'24/7'}, {effective});
  assert.equal(before.phone,null);
  assert.equal(before.hours,null);
  const after=structuredClone(before);
  for(const key of keys) {
    const lang=key.toLowerCase();
    assert.deepEqual(before.translations[lang],{name:`name-${key}`,description:`description-${key}`,locationDetail:`detail-${key}`});
    after.translations[lang]={name:`new-${key}`,description:'',locationDetail:`updated-${key}`};
  }
  after.phone='0901234567';after.hours='07:00';
  const changes=toPlaceContentChanges(diffLocationEditor(before,after));
  for(const key of keys) {
    assert.equal(changes[key],`new-${key}`);
    assert.equal(changes[`Information${key==='VN'?'VI':key}`],null);
    assert.equal(changes[`LocationDetail_${key}`],`updated-${key}`);
  }
  assert.equal(changes.Phone,'0901234567');assert.equal(changes.OpeningHours,'07:00');
  assert.equal(Object.keys(changes).length,17);
});
