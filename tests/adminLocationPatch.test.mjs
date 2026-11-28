import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function loadContract() {
  const source = readFileSync(new URL('../backend/locations/locationContract.ts', import.meta.url), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', js)(require, module, module.exports);
  return module.exports;
}

test('location editor maps names, descriptions and location details without mixing meanings', () => {
  const { toAdminLocation } = loadContract();
  const result = toAdminLocation({ mappedinId: 'a-1', id: 42, names: { vn: 'Nhà ga' }, descriptions: { vn: 'Mô tả' }, locationDetail: { vn: 'Tầng 2' }, uiImage: '/ui.png', editorImage: '/map.png', openingHours: '24/7' });
  assert.equal(result.translations.vn.name, 'Nhà ga');
  assert.equal(result.translations.vn.description, 'Mô tả');
  assert.equal(result.translations.vn.locationDetail, 'Tầng 2');
  assert.equal(result.image, '/ui.png');
  assert.equal(result.editorImage, '/map.png');
  assert.equal(result.hours, '24/7');
});

test('patch contract rejects invalid fields and checks explicit lengths', () => {
  const { validateLocationPatch } = loadContract();
  assert.throws(() => validateLocationPatch({ slug: 'ignored' }), /Unsupported/);
  assert.throws(() => validateLocationPatch({ names: { vn: 'x'.repeat(256) } }), /255/);
  assert.throws(() => validateLocationPatch({ phone: 123 }), /string/);
  assert.deepEqual(validateLocationPatch({ phone: null, names: { vi: '' } }), { phone: null, names: { vn: '' } });
});

test('patch contract preserves omitted fields and detects changed values', () => {
  const { diffAdminLocation, validateLocationPatch } = loadContract();
  const before = { phone: '123', hours: '24/7', translations: { vn: { name: 'Tên', description: 'Mô tả', locationDetail: 'Sảnh' } } };
  const after = { ...before, phone: '456' };
  assert.deepEqual(validateLocationPatch(diffAdminLocation(before, after)), { phone: '456' });
});
