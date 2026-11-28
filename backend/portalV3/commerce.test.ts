import assert from 'node:assert/strict';
import test from 'node:test';
import {activeCampaigns, validateCampaign, validatePartner} from './commerce';

const partner = {
    name: 'Nhà hàng Sân bay', brand: 'Bếp Việt', placeIds: ['place-a', 'place-b'], active: true
};
const assetId = '98bc578d-1417-4c3a-8e81-4af93718cb68';
const campaign = {
    name: 'Ưu đãi tháng 12',
    kind: 'sale',
    startsAt: '2026-12-01T08:00:00+07:00',
    endsAt: '2026-12-01T18:00:00+07:00',
    placeIds: ['place-a', 'place-b'],
    channels: ['web', 'mobile'],
    priority: 5,
    sponsored: false,
    enabled: true
};

test('partner keeps public and internal contacts in separate fields and links several places', () => {
    assert.deepEqual(validatePartner({
        ...partner, name: ' Nhà hàng Sân bay ', brand: ' Bếp Việt ',
        website: ' https://example.vn/menu ', publicContact: ' 1900 0000 ',
        internalContact: ' Quản lý cửa hàng ', placeIds: ['place-a', ' place-b ', 'place-a']
    }), {
        ...partner, website: 'https://example.vn/menu', publicContact: '1900 0000',
        internalContact: 'Quản lý cửa hàng'
    });
    assert.deepEqual(validatePartner({...partner, website: '', placeIds: [], active: false}),
        {...partner, placeIds: [], active: false});
});

test('partner rejects invalid input and caller-assigned identity fields', () => {
    for (const input of [null, [], {}, {...partner, name: ' '}, {...partner, brand: 1},
        {...partner, active: 'true'}, {...partner, placeIds: [' ']}, {...partner, placeIds: 'place-a'},
        {...partner, publicContact: null}, {...partner, id: 'spoof'}, {...partner, revision: 1}]) {
        assert.throws(() => validatePartner(input), {status: 400, code: 'INVALID_PARTNER'});
    }
});

test('place references normalize UUID casing before deduplication', () => {
    const placeId = '3f4ad828-a091-4908-a916-5d165395bde6';
    const placeIds = [placeId.toUpperCase(), 'Branch-B', placeId];
    assert.deepEqual(validatePartner({...partner, placeIds}).placeIds, [placeId, 'Branch-B']);
    assert.deepEqual(validateCampaign({...campaign, placeIds}).placeIds, [placeId, 'Branch-B']);
});

test('website and CTA allow absolute HTTP(S) and reject userinfo and ambiguous URLs', () => {
    for (const url of ['https://example.vn/a@b?q=a@b', 'http://example.vn/']) {
        assert.equal(validatePartner({...partner, website: url}).website, url);
        assert.equal(validateCampaign({...campaign, ctaUrl: url}).ctaUrl, url);
    }
    for (const url of ['javascript:alert(1)', 'ftp://example.vn', '//example.vn', '/offers', 'https:example.vn',
        'https:///example.vn', 'https://user@example.vn', 'https://user:pass@example.vn',
        'https://@example.vn', 'https://:@example.vn', 'https://exa\tmple.vn', 'https://example.vn\\@other.vn']) {
        assert.throws(() => validatePartner({...partner, website: url}), {field: 'website'});
        assert.throws(() => validateCampaign({...campaign, ctaUrl: url}), {field: 'ctaUrl'});
    }
});

test('campaign normalizes times and locales and keeps revision-pinned assets and zoom settings', () => {
    assert.deepEqual(validateCampaign({
        ...campaign,
        startsAt: '2026-12-01T08:00:00.1+07:00',
        endsAt: '2026-12-01T06:00-05:00',
        descriptions: {vi: ' Tiết kiệm ', 'zh-Hant': ' 折扣 ', en: ' '},
        channels: ['web', 'mobile', 'web'], placeIds: ['place-a', 'place-b', 'place-a'],
        priority: 7.5, sponsored: true, asset: {assetId, revision: 2}, minZoom: 18.5, maxZoom: 20
    }), {
        ...campaign, startsAt: '2026-12-01T01:00:00.100Z', endsAt: '2026-12-01T11:00:00.000Z',
        descriptions: {vi: 'Tiết kiệm', 'zh-hant': '折扣'},
        priority: 7.5, sponsored: true, asset: {assetId, revision: 2}, minZoom: 18.5, maxZoom: 20
    });
});

test('campaign requires a real timestamp with a time zone and an end after the start', () => {
    for (const startsAt of ['2026-12-01', '2026-12-01T01:00:00', '2026-02-29T01:00:00Z',
        '2026-11-31T01:00:00Z', '2026-12-01T24:00:00Z', '2026-12-01T01:00:60Z',
        '2026-12-01T01:00:00+24:00', '2026-12-01T01:00:00.1234Z', 0]) {
        assert.throws(() => validateCampaign({...campaign, startsAt}), {field: 'startsAt'});
    }
    assert.equal(validateCampaign({...campaign, startsAt: '2024-02-29T01:00:00Z'}).startsAt,
        '2024-02-29T01:00:00.000Z');
    for (const endsAt of ['2026-12-01T01:00:00Z', '2026-12-01T00:59:59Z']) {
        assert.throws(() => validateCampaign({...campaign, endsAt}), {field: 'endsAt'});
    }
});

test('campaign rejects malformed scope, metadata and descriptions', () => {
    for (const input of [
        {name: ' '}, {kind: 'broadcast'}, {startsAt: undefined}, {channels: []}, {channels: ['preview']},
        {channels: Array(1)}, {placeIds: []}, {placeIds: Array(1)}, {placeIds: ['place-a', 2]},
        {priority: Infinity}, {priority: '1'}, {sponsored: 1}, {enabled: undefined},
        {descriptions: []}, {descriptions: {vi: 1}}, {descriptions: {'invalid code': 'x'}},
        {descriptions: {vi: 'x', VI: 'y'}}, {descriptions: JSON.parse('{"__proto__":"x"}')},
        {asset: {assetId}}, {asset: {assetId: '', revision: 1}},
        {asset: {assetId, revision: 0}}, {asset: {assetId, revision: 1.5}},
        {asset: {assetId, revision: 1, url: 'https://example.vn'}},
        {minZoom: -1}, {maxZoom: NaN}, {minZoom: 20, maxZoom: 19}, {id: 'spoof'}, {revision: 1}
    ]) {
        assert.throws(() => validateCampaign({...campaign, ...input}), {status: 400, code: 'INVALID_CAMPAIGN'});
    }
});

test('campaign asset reference fits the asset library identifier and revision format', () => {
    assert.deepEqual(validateCampaign({...campaign, asset: {assetId: assetId.toUpperCase(), revision: 2147483647}}).asset,
        {assetId, revision: 2147483647});
    assert.throws(() => validateCampaign({...campaign, asset: {assetId: 'asset-a', revision: 2}}), {field: 'asset.assetId'});
    assert.throws(() => validateCampaign({...campaign, asset: {assetId, revision: 2147483648}}), {field: 'asset.revision'});
});

test('active campaigns use an inclusive start, exclusive end, channel and enabled flag', () => {
    const live = {...validateCampaign(campaign), id: 'live', revision: 3};
    const list = [
        live,
        {...live, id: 'disabled', enabled: false},
        {...live, id: 'kiosk', channels: ['kiosk'] as const},
        {...live, id: 'future', startsAt: '2026-12-01T02:00:00.000Z'},
        {...live, id: 'passed', endsAt: '2026-12-01T01:00:00.000Z'}
    ];
    assert.deepEqual(activeCampaigns(list, 'web', new Date(live.startsAt)), [live]);
    assert.deepEqual(activeCampaigns(list, 'mobile', Date.parse(live.startsAt)), [live]);
    assert.equal(activeCampaigns(list, 'kiosk', live.startsAt)[0].id, 'kiosk');
    assert.deepEqual(activeCampaigns([live], 'web', new Date(Date.parse(live.startsAt) - 1)), []);
    assert.deepEqual(activeCampaigns([live], 'web', live.endsAt), []);
    assert.deepEqual(activeCampaigns(list, 'web', new Date(NaN)), []);
});

test('active campaigns order by descending priority and ascending ID while retaining caller metadata', () => {
    const common = validateCampaign(campaign);
    const lower = {...common, id: 'c', priority: 1, revision: 3};
    const second = {...common, id: 'b', revision: 13, sponsored: true};
    const first = {...common, id: 'a', revision: 8};
    const source = Object.freeze([lower, second, first]);
    const sorted = activeCampaigns(source, 'web', common.startsAt);
    assert.deepEqual(sorted.map(({id, revision}) => [id, revision]), [['a', 8], ['b', 13], ['c', 3]]);
    assert.deepEqual(source, [lower, second, first]);
    assert.deepEqual(activeCampaigns([{...common, name: 'B'}, {...common, name: 'A'}], 'web', common.startsAt)
        .map(({name}) => name), ['A', 'B']);
});
