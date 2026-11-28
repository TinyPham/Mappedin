import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function loadSource(path) {
  const source = readFileSync(new URL(`../backend/${path}.ts`, import.meta.url), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', js)(name => name === '../portalV3/databasePolicy' ? loadSource('portalV3/databasePolicy').exports : require(name), module, module.exports);
  return module;
}
const module = loadSource('places/placeRepository');
const { validateSourceScope, validatePlaceId, compareLegacyShadow, PlaceReadError } = module.exports;

test('scope is explicit and only published staging legacy artifact is accepted', () => {
  assert.equal(validateSourceScope('legacy-import:v1'), 'legacy-import:v1');
  assert.throws(() => validateSourceScope(''), error => error instanceof PlaceReadError && error.status === 400);
  assert.throws(() => validateSourceScope('other-source'), error => error.status === 400);
  assert.throws(() => validatePlaceId('mappedin-123'), error => error.status === 400);
  assert.equal(validatePlaceId('0a8e4d9c-3cb2-44dc-9d98-911f7a5e1acb'), '0a8e4d9c-3cb2-44dc-9d98-911f7a5e1acb');
});

test('shadow checks content, classification and geometry for a source-scoped place', () => {
  const snapshot = { AreaListID: 45, MappedinID: 'mappedin-45', Name: 'Quầy A', VN: 'Quầy A', Phone: '123' };
  const assignments = [{ AssignmentID: 2, SubCategoryID: 99 }, { AssignmentID: 1, SubCategoryID: 3 }];
  assert.deepEqual(compareLegacyShadow({
    contentJson: JSON.stringify(snapshot), sourceJson: JSON.stringify(snapshot),
    assignmentsJson: JSON.stringify(assignments), sourceAssignmentsJson: JSON.stringify([...assignments].reverse()),
    binding: { sourceAreaListId: 45, sourceMappedinId: 'mappedin-45', sourceFloorKey: 'GF' },
    source: { areaListId: 45, mappedinId: 'mappedin-45', floorKey: 'GF' }
  }), []);
  assert.deepEqual(compareLegacyShadow({
    contentJson: JSON.stringify(snapshot), sourceJson: JSON.stringify({ ...snapshot, Phone: '456' }),
    assignmentsJson: JSON.stringify(assignments), sourceAssignmentsJson: JSON.stringify(assignments),
    binding: { sourceAreaListId: 45, sourceMappedinId: 'mappedin-45', sourceFloorKey: 'GF' },
    source: { areaListId: 45, mappedinId: 'mappedin-45', floorKey: '1F' }
  }), ['content', 'geometry']);
  assert.deepEqual(compareLegacyShadow({
    contentJson: JSON.stringify(snapshot), sourceJson: JSON.stringify(snapshot),
    assignmentsJson: '[]', sourceAssignmentsJson: null,
    binding: { sourceAreaListId: 45, sourceMappedinId: 'mappedin-45', sourceFloorKey: 'GF' },
    source: { areaListId: 45, mappedinId: 'mappedin-45', floorKey: 'GF' }
  }), []);
});

test('staging guard blocks source and other databases before any Place query', async () => {
  const { getPublishedPlace, listPublishedFloors } = module.exports;
  for (const [databaseName, databaseId] of [['MappedIn3DModels', 5], ['Production', 7]]) {
    let queries = 0;
    const fakePool = {
      request() {
        return {
          async query() {
            queries++;
            assert.equal(queries, 1, 'Only DB identity check may run');
            return { recordset: [{ databaseName, databaseId, sourceId: 5 }] };
          }
        };
      }
    };
    await assert.rejects(
      getPublishedPlace(fakePool, {}, '0a8e4d9c-3cb2-44dc-9d98-911f7a5e1acb', 'legacy-import:v1'),
      error => error.status === 503 && error.code === 'STAGING_ONLY'
    );
    assert.equal(queries, 1);
    queries = 0;
    await assert.rejects(
      listPublishedFloors(fakePool, {}, 'legacy-import:v1'),
      error => error.status === 503 && error.code === 'STAGING_ONLY'
    );
    assert.equal(queries, 1);
  }
});
