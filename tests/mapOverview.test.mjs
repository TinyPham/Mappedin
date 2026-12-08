import assert from 'node:assert/strict';
import test from 'node:test';
import {buildMapOverviewSections} from '../src/admin/dashboard/mapOverview.js';

function build(features, sources = {}) {
  return Object.fromEntries(buildMapOverviewSections({
    allowed: feature => features.includes(feature),
    request: () => assert.fail('Unexpected dashboard request'),
    ...sources
  }).map(section => [section.id, section]));
}

const values = rows => rows.map(row => row.value);

test('summarizes the supplied inventory using scoped labels', async () => {
  const initialData = {
    categories: [{id: 7, names: {vn: 'Dịch vụ'}}],
    subcategories: [{id: 15, categoryId: 7}, {id: 16, categoryId: 7}],
    floors: [{mappedinId: 'f_1', names: {vn: 'Tầng 1'}}],
    locations: {a: {categoryId: 7}, b: {categoryId: null}}
  };
  const kiosks = [{isActive: true, floorId: 'f_1'}, {isActive: false, floorId: 'f_1'}, {isActive: true}];
  const models = [{floorId: 'f_1', displayWebsite: 1}, {floorId: 'f_1', displayWebsite: 0}, {floorId: null}];
  const sections = build(['categories', 'floors', 'locations', 'kiosks', 'models'], {initialData, kiosks, models});

  assert.deepEqual(Object.keys(sections), ['categories', 'floors', 'locations', 'models', 'kiosks']);
  assert.equal(sections.locations.href, '/admin/locations');
  assert.deepEqual(values((await sections.categories.load()).stats), [1, 2]);
  assert.deepEqual((await sections.categories.load()).bars, [{label: 'Dịch vụ', value: 2}]);
  assert.deepEqual(values((await sections.floors.load()).stats), [1]);
  assert.deepEqual((await sections.locations.load()).bars, [
    {label: 'Chưa phân loại', value: 1}, {label: 'Dịch vụ', value: 1}
  ]);
  assert.deepEqual(values((await sections.models.load()).stats), [3, 1, 1, 1]);
  assert.deepEqual((await sections.models.load()).bars, [
    {label: 'Tầng 1', value: 2}, {label: 'Chưa xác định tầng', value: 1}
  ]);
  const kioskSummary = await sections.kiosks.load();
  assert.deepEqual(values(kioskSummary.stats), [3, 2, 1]);
  assert.deepEqual(kioskSummary.bars, [
    {label: 'Tầng 1', value: 2}, {label: 'Chưa xác định tầng', value: 1}
  ]);
  assert.match(kioskSummary.note, /trực tuyến/);
});

test('distinguishes missing sources from a successful empty inventory', async () => {
  const features = ['categories', 'floors', 'locations', 'models', 'kiosks'];
  const empty = build(features, {initialData: {categories: [], subcategories: [], floors: [], locations: {}}, kiosks: [], models: []});
  for (const section of Object.values(empty)) assert.ok((await section.load()).stats.every(stat => stat.value === 0));
  for (const section of Object.values(build(features))) {
    const result = await section.load();
    assert.deepEqual(result.stats, []);
    assert.ok(result.note);
  }
});

test('bounds breakdowns and hides floor and category names outside their permission', async () => {
  const models = Array.from({length: 25}, (_, index) => ({floorId: `f_${index}`, displayWebsite: 1}));
  const sections = build(['models', 'locations'], {
    models,
    initialData: {
      floors: [{mappedinId: 'f_0', names: {vn: 'Restricted floor'}}],
      categories: [{id: 1, names: {vn: 'Restricted category'}}],
      locations: {p: {categoryId: 1}}
    }
  });
  const {bars} = await sections.models.load();
  assert.ok(bars.length < models.length);
  assert.equal(values(bars).reduce((sum, count) => sum + count), models.length);
  assert.ok(bars.every(bar => bar.label !== 'Restricted floor'));
  assert.deepEqual((await sections.locations.load()).bars, [{label: 'Danh mục 1', value: 1}]);
});

test('guards optional sources by feature and portal capability before loading', async () => {
  const features = ['assets', 'runtime-settings', 'releases', 'approvals', 'accounts'];
  assert.deepEqual(Object.keys(build(features)), ['accounts']);
  assert.deepEqual(Object.keys(build(['dashboard'], {stagingWorkflows: true})), []);
  const calls = [];
  const sections = build(['approvals'], {stagingWorkflows: true, request: async path => {
    calls.push(path);
    return {events: [], nextAfterRevision: null};
  }});
  assert.deepEqual(calls, []);
  assert.deepEqual(Object.keys(sections), ['approvals']);
  assert.deepEqual(values((await sections.approvals.load()).stats), [0]);
  assert.deepEqual(calls, ['/admin/releases/audit-export?siteId=default&channelId=internal-test&afterRevision=0&limit=100']);
});

test('uses the asset total, release metadata and authorized account statuses', async () => {
  const responses = {
    '/admin/asset-library?limit=1&offset=0': {total: 250, assets: [{}]},
    '/admin/runtime-config': {defaults: {theme: 'classic', locale: 'vn'}, capabilities: {themes: ['classic'], locales: ['vn', 'en']}},
    '/admin/releases?siteId=default&channelId=internal-test': {
      assignment: {revision: 4}, releases: [{releaseId: 'one'}, {releaseId: 'two'}]
    },
    '/auth/users': {items: [{isActive: true, role: 'admin'}, {isActive: false, role: 'operator'}]}
  };
  const sections = build(['assets', 'runtime-settings', 'releases', 'accounts'], {
    stagingWorkflows: true,
    request: async (path, options) => {
      assert.ok(Object.hasOwn(responses, path), path);
      assert.equal(options?.method ?? 'GET', 'GET');
      return responses[path];
    }
  });
  assert.deepEqual(values((await sections.assets.load()).stats), [250]);
  assert.deepEqual(values((await sections['runtime-settings'].load()).stats), ['classic', 'vn', 1, 2]);
  assert.deepEqual(values((await sections['map-releases'].load()).stats), [2, 4]);
  assert.equal(sections.accounts.href, '/admin/account');
  assert.deepEqual(values((await sections.accounts.load()).stats), [2, 1, 1]);
});

test('labels the bounded release audit as partial and handles source errors independently', async () => {
  const sections = build(['approvals', 'assets', 'accounts'], {stagingWorkflows: true, request: async path => {
    if (path.includes('audit-export')) return {
      events: Array.from({length: 100}, (_, index) => ({operation: index < 20 ? 'rollback' : 'publish'})),
      nextAfterRevision: 100
    };
    if (path === '/auth/users') throw new Error('sensitive request details');
    return {assets: [{}]};
  }});
  const audit = await sections.approvals.load();
  assert.deepEqual(values(audit.stats), [100]);
  assert.deepEqual(values(audit.bars), [80, 20]);
  assert.match(audit.note, /còn sự kiện/i);
  for (const feature of ['assets', 'accounts']) {
    const result = await sections[feature].load();
    assert.deepEqual(result.stats, []);
    assert.ok(result.note);
    assert.doesNotMatch(result.note, /sensitive/);
  }
});
