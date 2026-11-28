import assert from 'node:assert/strict';
import test from 'node:test';
import { assertStoreTargets, canAccessStoreWorkspace, projectStoreCampaigns, nextStoreCampaign } from './storeCampaignPolicy';
import type { Campaign } from './commerce';

const campaign: Campaign = { name: 'Sale', kind: 'sale', startsAt: '2026-11-28T00:00:00.000Z', endsAt: '2026-11-29T00:00:00.000Z',
    channels: ['web'], placeIds: ['a', 'b'], priority: 0, sponsored: false, enabled: true };

test('allowed scope covers every target including stores removed from a replacement', () => {
    const rights = new Map([['a', new Set(['campaign:submit', 'campaign:publish'])], ['b', new Set(['campaign:submit'])]]);
    assert.doesNotThrow(() => assertStoreTargets(rights, campaign.placeIds, 'campaign:submit'));
    assert.throws(() => assertStoreTargets(rights, campaign.placeIds, 'campaign:publish'), { status: 403 });
    assert.throws(() => assertStoreTargets(rights, ['a', 'foreign'], 'campaign:submit'), { status: 403 });
    const published = nextStoreCampaign(null, 'publish', campaign);
    const replacement = nextStoreCampaign(published, 'submit', { ...campaign, placeIds: ['a'] });
    assert.throws(() => assertStoreTargets(rights, [...replacement.value.placeIds, ...replacement.published!.value.placeIds], 'campaign:publish'), { status: 403 });
});

test('submission and rejection preserve the last published revision; approval publishes the exact submission', () => {
    const published = nextStoreCampaign(null, 'publish', campaign);
    const pending = nextStoreCampaign(published, 'submit', { ...campaign, name: 'Replacement' });
    assert.equal(pending.status, 'pending');
    assert.deepEqual(pending.published, { revision: 1, value: campaign });
    assert.deepEqual(nextStoreCampaign(pending, 'reject').published, pending.published);
    const approved = nextStoreCampaign(pending, 'approve');
    assert.equal(approved.status, 'published');
    assert.equal(approved.published?.value.name, 'Replacement');
    assert.throws(() => nextStoreCampaign(approved, 'approve'), { status: 409 });
});

test('scoped portal accounts only reach scoped endpoints and initialization', () => {
    const base = '/api/admin/v3/store-workspace';
    assert.equal(canAccessStoreWorkspace('GET', `${base}?q=x`), true);
    assert.equal(canAccessStoreWorkspace('GET', '/api/init-data'), true);
    assert.equal(canAccessStoreWorkspace('POST', `${base}/campaigns`), true);
    assert.equal(canAccessStoreWorkspace('POST', `${base}/campaigns/a/review`), false);
    assert.equal(canAccessStoreWorkspace('GET', '/api/admin/v3/entities/campaign'), false);
    assert.equal(canAccessStoreWorkspace('POST', '/api/admin/v3/store-access/groups'), false);
    assert.equal(canAccessStoreWorkspace('POST', '/api/admin/places/a/content/batch/apply'), false);
});

test('public projection preserves other campaigns and only adds campaigns valid for all stores on the channel', () => {
    const prior = { id: 'old', revision: 1, value: campaign };
    const delegated = { id: 'new', revision: 2, value: campaign };
    assert.deepEqual(projectStoreCampaigns([prior], [delegated], new Set(['a', 'b']), 'web'), [prior, delegated]);
    assert.deepEqual(projectStoreCampaigns([prior], [delegated], new Set(['a']), 'web'), [prior]);
    assert.deepEqual(projectStoreCampaigns([prior], [delegated], new Set(['a', 'b']), 'kiosk'), [prior]);
});
