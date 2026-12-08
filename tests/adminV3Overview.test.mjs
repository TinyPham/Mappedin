import assert from 'node:assert/strict';
import test from 'node:test';
import {can} from '../src/admin/account/permissions.js';
import {createV3OverviewSections} from '../src/admin/dashboard/v3Overview.js';

function setup(features, responses, options = {}) {
  const calls = [];
  const session = {authenticated: true, role: 'operator', permissions: features.map(feature => feature + ':view')};
  const sections = createV3OverviewSections({
    request: async path => {
      calls.push(path);
      assert.ok(Object.hasOwn(responses, path), `Unexpected request ${path}`);
      return responses[path];
    },
    allowed: feature => can(session, feature),
    days: 7,
    channel: 'all',
    ...options,
  });
  assert.deepEqual(calls, []);
  return {sections, calls};
}

test('sections use their individual view permissions and actual panel URLs', async () => {
  const base = '/admin/v3';
  const {sections, calls} = setup(['places', 'services', 'campaigns', 'integrations'], {
    [base + '/places?summary=true']: {total: 320, active: 317, navigable: 310, floors: [{label: 'Tầng 1', value: 317}]},
    [base + '/entities/service']: {items: [{value: {active: true, channels: ['web','kiosk','mobile']}}, {value: {active: false}}]},
    [base + '/entities/campaign']: {items: []},
    [base + '/providers/overview']: {profiles: [{value: {active: true}}, {value: {active: false}}], mappings: []},
  });
  assert.deepEqual(sections.map(section => [section.id, section.href]), [
    ['places', '/admin/place-management?panel=places'],
    ['services', '/admin/place-management?panel=service'],
    ['campaigns', '/admin/place-management?panel=campaign'],
    ['integrations', '/admin/place-management?panel=providers'],
  ]);
  const results = await Promise.all(sections.map(section => section.load()));
  assert.deepEqual(results.map(result => result.stats[0].value), [320, 2, 0, 2]);
  assert.deepEqual(results[0].stats.map(stat => stat.value), [320, 317, 310]);
  assert.deepEqual(results[1].bars.map(bar => bar.value), [1, 1, 1]);
  assert.equal(calls.length, 4);
  const partners = setup(['partners'], {[base + '/entities/partner']: {items: [{value: {active: true}}]}});
  assert.equal(partners.sections[0].href, '/admin/place-management?panel=partner');
  assert.equal((await partners.sections[0].load()).stats[0].value, 1);
  assert.deepEqual(setup([], {}).sections, []);
});

test('booking counts come from summaries and respect the selected channel', async () => {
  const responses = {
    '/admin/v3/bookings/web?summary=true': {items: [{status: 'confirmed', total: 301}]},
    '/admin/v3/bookings/kiosk?summary=true': {items: [{status: 'confirmed', total: 2}, {status: 'expired', total: 60}]},
    '/admin/v3/bookings/mobile?summary=true': {items: []},
  };
  const all = setup(['bookings'], responses);
  const data = await all.sections[0].load();
  assert.deepEqual(data.stats.map(stat => stat.value), [363, 301, 62, 0]);
  assert.deepEqual(data.bars.map(bar => bar.value), [0, 303, 0, 0, 60]);
  assert.deepEqual(all.calls, Object.keys(responses));
  const kiosk = setup(['bookings'], responses, {channel: 'kiosk'});
  assert.equal(kiosk.sections[0].href, '/admin/place-management?panel=bookings&channel=kiosk');
  assert.equal((await kiosk.sections[0].load()).stats[0].value, 62);
  assert.deepEqual(kiosk.calls, ['/admin/v3/bookings/kiosk?summary=true']);
});

test('release revisions use the authoritative head even when history omits it', async () => {
  const {sections} = setup(['releases'], {
    '/admin/v3/releases?channel=web': {
      head: {releaseId: 'active', revision: 82},
      releases: Array.from({length: 60}, () => ({state: 'candidate'})),
    },
    '/admin/v3/releases?channel=kiosk': {head: {releaseId: null, revision: 0}, releases: []},
    '/admin/v3/releases?channel=mobile': {
      head: {releaseId: 'mobile-active', revision: 4},
      releases: [{state: 'published'}],
    },
  });
  assert.equal(sections[0].href, '/admin/place-management?panel=release&channel=all');
  const {stats, bars, note} = await sections[0].load();
  assert.deepEqual(stats.map(stat => stat.value), [82, 'Chưa phát hành', 4]);
  assert.deepEqual(bars.map(bar => bar.value), [60, 0, 0, 1, 0]);
  assert.match(note, /60/);
});

test('metrics lead the overview and sum interaction types and days in Vietnam time', async t => {
  t.mock.timers.enable({apis: ['Date'], now: new Date('2026-12-07T18:00:00Z')});
  for (const days of [7, 14, 30]) {
    const path = `/admin/v3/metrics?days=${days}&channel=mobile`;
    const {sections, calls} = setup(['dashboard', 'places'], {
      [path]: {days, items: [
        {day: '2026-12-08', channel: 'mobile', kind: 'search', total: 10},
        {day: '2026-12-08', channel: 'mobile', kind: 'route-request', total: 6},
        {day: '2026-12-06', channel: 'mobile', kind: 'search', total: 2},
      ]},
    }, {days, channel: 'mobile'});
    assert.equal(sections[0].id, 'metrics');
    assert.equal(sections[0].href, '/admin/place-management?panel=metrics&channel=mobile');
    const {stats, trend} = await sections[0].load();
    assert.equal(stats[0].value, 18);
    assert.equal(trend.length, days);
    assert.deepEqual(trend.slice(-3), [
      {label: '2026-12-06', value: 2}, {label: '2026-12-07', value: 0}, {label: '2026-12-08', value: 16},
    ]);
    assert.deepEqual(calls, [path]);
  }
  const all = setup(['dashboard'], {'/admin/v3/metrics?days=7': {items: []}});
  assert.equal((await all.sections[0].load()).trend.every(day => day.value === 0), true);
  const previousDay = setup(['dashboard'], {'/admin/v3/metrics?days=7': {
    asOfDay: '2026-12-07', items: [{day: '2026-12-01', kind: 'search', total: 3}],
  }});
  const {trend} = await previousDay.sections[0].load();
  assert.deepEqual(trend[0], {label: '2026-12-01', value: 3});
  assert.equal(trend.at(-1).label, '2026-12-07');
});
