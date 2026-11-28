import assert from 'node:assert/strict';
import test from 'node:test';
import { buildModelCatalog, type CatalogRow, type InstanceRow } from './modelCatalog';

function catalog(id: number, fileName: string, fields: Partial<CatalogRow> = {}): CatalogRow {
    return {
        id, name: 'Test model', fileName, thumbnail: 'cart.png', active: true,
        scaleX: 2, scaleY: 3, scaleZ: 4, rotationX: 90, rotationY: 0, rotationZ: 180, ...fields
    };
}

function instance(uuid: string, modelUrl: string, fields: Partial<InstanceRow> = {}): InstanceRow {
    return {
        uuid, name: null, modelUrl, active: true, displayWebsite: true,
        floorId: 'F1', latitude: 10.5, longitude: 106.4, elevation: null,
        scaleX: 3, scaleY: -2, scaleZ: 5, rotationX: 15, rotationY: 20, rotationZ: 30, ...fields
    };
}

test('matches local references by full path and reports stored placement impact separately from catalog defaults', () => {
    const templates = [catalog(7, 'cart model.glb'), catalog(9, 'section/cart model.glb')];
    const rows = [
        instance('first', './Model3D/cart%20model.glb'),
        instance('second', '/Model3D/cart model.glb', { displayWebsite: false, floorId: 'F2' }),
        instance('third', 'cart model.glb', { active: false, floorId: 'F1' }),
        instance('fourth', 'Model3D/section/cart model.glb')
    ];
    const before = structuredClone({ templates, rows });
    const report = buildModelCatalog(templates, rows);
    assert.deepEqual({ templates, rows }, before);
    assert.equal(report.readOnly, true);
    assert.equal(report.publishAllowed, false);
    assert.deepEqual(report.summary, {
        templateCount: 2, instanceCount: 4, matches: { matched: 4, ambiguous: 0, unmatched: 0, unsupported: 0 }
    });
    assert.deepEqual(report.instances.map(item => item.templateMatch.templateId), [7, 7, 7, 9]);
    assert.equal(report.templates[0].assetReference, 'cart model.glb');
    assert.equal(report.templates[0].thumbnailReference, 'cart.png');
    assert.deepEqual(report.templates[0].defaults, { scale: [2, 3, 4], rotation: [90, 0, 180] });
    assert.deepEqual(report.instances[0].transform, { scale: [3, -2, 5], rotation: [15, 20, 30] });
    assert.deepEqual(report.instances[0].anchor, { floorId: 'F1', latitude: 10.5, longitude: 106.4, elevation: null });
    assert.deepEqual(report.templates[0].impact, {
        matchedInstanceCount: 3, ambiguousInstanceCount: 0, displayWebsiteCount: 2,
        floors: [
            { floorId: 'F1', instanceCount: 2, displayWebsiteCount: 2 },
            { floorId: 'F2', instanceCount: 1, displayWebsiteCount: 0 }
        ]
    });
    assert.deepEqual(report.templates[0].readiness, { status: 'unverified', publicationReady: false });
    assert.deepEqual(report.instances[0].readiness, { status: 'unverified', publicationReady: false });
});

test('exposes ambiguous and inactive references without choosing an active duplicate or losing impact', () => {
    const report = buildModelCatalog([
        catalog(1, 'cart.glb'), catalog(2, '/Model3D/cart.glb', { active: false }),
        catalog(3, 'unused.glb', { active: false })
    ], [
        instance('ambiguous', 'cart.glb'),
        instance('inactive', 'unused.glb'),
        instance('unmatched', 'missing.glb')
    ]);
    assert.deepEqual(report.instances.map(item => item.templateMatch), [
        { status: 'ambiguous', templateId: null, candidateTemplateIds: [1, 2] },
        { status: 'matched', templateId: 3, candidateTemplateIds: [3] },
        { status: 'unmatched', templateId: null, candidateTemplateIds: [] }
    ]);
    assert.deepEqual(report.templates.map(item => item.impact.ambiguousInstanceCount), [1, 1, 0]);
    assert.deepEqual(report.templates.map(item => item.impact.matchedInstanceCount), [0, 0, 1]);
    assert.ok(report.templates[0].issues.includes('CATALOG_REFERENCE_DUPLICATE'));
    assert.ok(report.instances[1].issues.includes('INSTANCE_TEMPLATE_INACTIVE'));
    assert.ok(report.instances.every(item => item.readiness.status === 'blocked'));
});

test('never links remote, deceptive path, versioned, or case-variant references by basename', () => {
    const unsupported = [
        'https://user:secret@remote.invalid/Model3D/cart.glb?token=secret',
        '//remote.invalid/Model3D/cart.glb', 'data:model/gltf-binary;base64,U0VDUkVU',
        '/elsewhere/Model3D/cart.glb', '../Model3D/cart.glb', './cart.glb',
        'Model3D/../cart.glb', 'Model3D/%2e%2e/cart.glb', 'Model3D/inner%2fcart.glb',
        'Model3D/inner%252fcart.glb', 'Model3D/%ZZ/cart.glb',
        'Model3D/inner\\cart.glb', '/Model3D/cart.glb?version=2', '/Model3D/cart.glb#part', 'glb', 'gltf'
    ];
    const report = buildModelCatalog([
        catalog(1, 'cart.glb', { thumbnail: 'https://remote.invalid/cart.png?token=secret' }),
        catalog(2, unsupported[0])
    ], [
        ...unsupported.map((url, index) => instance(String(index), url)),
        instance('case', 'Cart.glb'),
        instance('folder', 'unrelated/cart.glb')
    ]);
    assert.ok(report.instances.slice(0, -2).every(item => item.templateMatch.status === 'unsupported' && item.assetReference === null));
    assert.ok(report.instances.slice(-2).every(item => item.templateMatch.status === 'unmatched'));
    assert.equal(report.templates[0].thumbnailReference, null);
    assert.equal(report.templates[1].assetReference, null);
    assert.ok(report.templates[1].issues.includes('CATALOG_ASSET_REFERENCE_UNSUPPORTED'));
    assert.doesNotMatch(JSON.stringify(report), /remote\.invalid|secret|U0VDUkVU/);
});

test('compares only the known legacy loopback aliases as Model3D paths', () => {
    const report = buildModelCatalog([catalog(1, 'cart.glb')], [
        instance('ipv4', 'http://127.0.0.1:3002/Model3D/cart.glb'),
        instance('legacy-localhost', 'http://localhost:3002/Model3D/cart.glb'),
        instance('other-port', 'http://localhost:3001/Model3D/cart.glb'),
        instance('other-mount', 'http://localhost:3002/elsewhere/Model3D/cart.glb'),
        instance('credentials', 'http://user:secret@localhost:3002/Model3D/cart.glb'),
        instance('qualified', 'http://localhost:3002/Model3D/cart.glb?token=secret')
    ]);
    assert.deepEqual(report.instances.map(item => item.templateMatch.status),
        ['matched', 'matched', 'unsupported', 'unsupported', 'unsupported', 'unsupported']);
    assert.equal(report.templates[0].impact.matchedInstanceCount, 2);
    assert.doesNotMatch(JSON.stringify(report), /http:\/\/|3002|secret/);
});

test('preserves incomplete metadata and flags format and placement checks without asserting runtime readiness', () => {
    const report = buildModelCatalog([
        catalog(1, 'FLB-1.glb', { name: '', scaleX: null, scaleZ: 0, rotationX: null, thumbnail: null }),
        catalog(2, 'test.gltf'),
        catalog(3, 'car.json')
    ], [
        instance('incomplete', 'FLB-1.glb', { floorId: null, latitude: null, longitude: 181, scaleX: 0, rotationZ: NaN }),
        instance('gltf', 'test.gltf'),
        instance('car', 'car.json')
    ]);
    assert.deepEqual(report.templates.map(item => item.formatHint), ['glb', 'gltf', 'legacy-car-json']);
    assert.deepEqual(report.templates[0].defaults, { scale: [null, 3, 0], rotation: [null, 0, 180] });
    assert.ok(report.templates[0].issues.includes('CATALOG_NAME_MISSING'));
    assert.ok(report.templates[0].issues.includes('CATALOG_DEFAULT_SCALE_INVALID'));
    assert.ok(report.templates[0].issues.includes('CATALOG_DEFAULT_ROTATION_INVALID'));
    assert.ok(report.templates[2].issues.includes('LEGACY_MODEL_FORMAT_REQUIRES_REVIEW'));
    assert.equal(report.templates[2].readiness.status, 'blocked');
    const incomplete = report.instances[0];
    assert.deepEqual(incomplete.transform, { scale: [0, -2, 5], rotation: [15, 20, null] });
    assert.ok(incomplete.issues.includes('INSTANCE_FLOOR_MISSING'));
    assert.ok(incomplete.issues.includes('INSTANCE_ANCHOR_INVALID'));
    assert.ok(incomplete.issues.includes('INSTANCE_SCALE_INVALID'));
    assert.ok(incomplete.issues.includes('INSTANCE_ROTATION_INVALID'));
    assert.equal(incomplete.readiness.status, 'blocked');
    assert.ok([...report.templates, ...report.instances].every(item => item.readiness.publicationReady === false));
});
