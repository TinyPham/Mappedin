import assert from 'node:assert/strict';
import test from 'node:test';
import { mergePortalMapSearch, readPortalMapSearch, renderPortalMapSearch } from '../../src/portalV3/mapSearch.js';
import { rankWayfindingSearchResults } from '../../src/navigation/wayfindingSearchRules.js';

const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const allowedFloorIds = new Set(['public-1', 'public-2']);
const object = (mappedinId, name, floorId = 'public-1', operational = false) => ({ id: mappedinId, name, floorId, operational });
const place = (n, name, locationRef, fields = {}) => ({
    id: id(n), name, nameLocale: 'vi', type: 'shop', brand: null, floorId: null, floorLabel: null,
    canNavigate: locationRef != null, locationRef, categoryId: null, subCategoryId: null,
    openingStatus: { state: 'unknown', nextChangeAt: null, asOf: '2026-11-25T01:00:00Z' }, badges: [], ...fields
});
const ref = (mappedinId, mappedinFloorId = 'public-1') => ({ mappedinId, floorId:id(30),mappedinFloorId });
const eligible = obj => rankWayfindingSearchResults({ objects: [obj], allowedFloorIds })[0];

test('a previous GF release resolves its old A1 link to the current geometry', () => {
    const old = 'm_dae8f26a40f6017f', gf = 'm_ac567aa0069af653';
    const door = object('e_8465f953ea7e46b1', 'Cửa A1', gf);
    const result = mergePortalMapSearch({
        items: [place(1, door.name, ref('e_526ae0f4146d9a93', old), {mapFloorId: old})],
        objects: [door], legacy: [], allowedFloorIds: new Set([gf]),
        getEligible: obj => ({primaryObject: obj, name: obj.name, floorId: obj.floorId}),
        getFloorLabel: row => row.floorId, isOperational: () => false
    });
    assert.deepEqual(result.mapResults.map(row => row.object.id), [door.id]);
});

function merge(items, objects, legacy = []) {
    return mergePortalMapSearch({ items, objects, legacy, allowedFloorIds, getEligible: eligible,
        getFloorLabel: row => row.floorId, isOperational: obj => obj.operational });
}

test('keeps V2 operational priority, then uses API order for map results and deduplicates', () => {
    const gate = object('gate', 'Cửa ra tàu bay A1', 'public-1', true);
    const first = object('one', 'Cửa hàng 1');
    const second = object('two', 'Cửa hàng 2');
    const legacyOnly = object('old', 'Cửa hàng cũ');
    const result = merge([
        place(2, 'Cửa hàng mới 2', ref('two')), place(1, 'Cửa hàng mới 1', ref('one')),
        place(3, 'Tên quảng cáo A1', ref('gate')), place(4, 'Trùng hình học', ref('two')),
        place(5, 'Danh mục', null), place(5, 'Tên trùng UUID', null)
    ], [gate, first, second, legacyOnly], [first, legacyOnly, gate].map(eligible));
    assert.deepEqual(result.mapResults.map(row => [row.object.id, row.name]), [
        ['gate', gate.name], ['two', 'Cửa hàng mới 2'], ['one', 'Cửa hàng mới 1'], ['old', legacyOnly.name]
    ]);
    assert.deepEqual(result.catalogResults.map(row => row.id), [id(5)]);
});

test('unverified geometry is viewer-only and restricted locations are suppressed', () => {
    const good = object('good', 'Cửa hàng');
    const restricted = object('staff', 'Phòng nhân viên', 'staff-floor');
    const excluded = object('zone', 'Khu vực hạn chế A');
    const dup1 = object('duplicate', 'Hai đối tượng');
    const dup2 = object('duplicate', 'Hai đối tượng');
    const result = merge([
        place(1, 'Được phép', ref('good')),
        place(2, 'Tầng nhân viên', ref('staff', 'staff-floor')),
        place(3, 'Khu vực hạn chế', ref('zone')),
        place(4, 'Tham chiếu cũ', ref('good', 'public-2')),
        place(5, 'Không có hình học', null),
        place(6, 'Đối tượng trùng mã', ref('duplicate')),
        place(7, 'Thiếu trường mới', undefined, { canNavigate: true }),
        place(8, 'Tầng ngoài phạm vi', null, { mapFloorId: 'staff-floor' }),
        place(9, 'Chỉ xem chi tiết', ref('good'), { canNavigate: false }),
        place(10, 'Dữ liệu sai tầng', ref('good'), { mapFloorId: 'public-2' })
    ], [good, restricted, excluded, dup1, dup2]);
    assert.deepEqual(result.mapResults.map(row => row.object.id), ['good']);
    assert.deepEqual(result.catalogResults.map(row => row.id), [4, 5, 6, 7, 9, 10].map(id));
});

test('resolves Mappedin floor IDs independently of the stable floor UUID',()=>{
    const item=object('shop-1','Coffee', 'public-1');
    const stable=id(31);
    const result=merge([place(12,'Cà phê',{mappedinId:'shop-1',floorId:stable,mappedinFloorId:'public-1'},
        {floorId:stable,mapFloorId:'public-1'})],[item]);
    assert.equal(result.mapResults[0]?.object.id,'shop-1');
    assert.deepEqual(result.catalogResults,[]);
});

function api({ releaseId = id(20), search = true, items = [], asOf = 1000, expiresAt = 2000 } = {}) {
    const reads = [];
    const fetchImpl = async (path, request) => {
        reads.push({ path, request });
        if (path.endsWith('/bootstrap')) return Response.json({ apiVersion: 1, siteId: 'test-site', channel: 'kiosk',
            revision: 1, releaseId, languages: ['vi'], placeTypes: [], galleryIntervalMs: 10000,
            capabilities: { places: Boolean(releaseId), search, campaigns: false, services: false } });
        return Response.json({ releaseId, items, total: items.length, nextCursor: null,
            asOf: new Date(asOf).toISOString(), expiresAt: new Date(expiresAt).toISOString() });
    };
    return { fetchImpl, reads };
}

const searchOptions = { query: '  Cà phê  ', site: 'test-site', channel: 'kiosk', locale: 'vi', now: () => 1500 };

test('queries one anonymous search page pinned to the release without per-result reads', async () => {
    const { fetchImpl, reads } = api({ items: [place(1, 'Cà phê', ref('coffee')), place(2, 'Cà phê 2', null)] });
    const result = await readPortalMapSearch({ ...searchOptions, fetchImpl });
    assert.deepEqual(result.items.map(row => row.locationRef), [ref('coffee'), null]);
    assert.equal(result.expiresAt, 2000);
    assert.equal(reads.length, 2);
    assert.match(reads[0].path, /^\/api\/v1\/sites\/test-site\/channels\/kiosk\/bootstrap$/);
    const url = new URL(reads[1].path, 'https://fixture.test');
    assert.equal(url.pathname, '/api/v1/sites/test-site/channels/kiosk/search');
    assert.equal(url.searchParams.get('q'), 'Cà phê');
    assert.equal(reads[1].request.headers.get('X-Portal-Release'), id(20));
    assert.equal(reads[1].request.credentials, 'omit');
});

test('loads a named destination from the published channel and rejects content-only bindings', async () => {
    const { readPortalMapDestination } = await import('../../src/portalV3/mapSearch.js');
    const selected = id(1);
    const detail = { ...place(1, 'Sảnh khách sạn', ref('lobby')), description: '', descriptionLocale: null,
        phone: null, website: null, gallery: [], legacyImage: null, legacyHours: null, extras: [] };
    const original = api();
    const reads = [];
    const fetcher = canNavigate => async (path, options) => {
        reads.push({path,options});
        if (path.endsWith('/bootstrap')) return original.fetchImpl(path, options);
        return Response.json({releaseId:id(20),place:{...detail,canNavigate}});
    };
    assert.equal((await readPortalMapDestination({...searchOptions,placeId:selected,fetchImpl:fetcher(true)})).id, selected);
    assert.equal(reads[1].options.headers.get('X-Portal-Release'), id(20));
    assert.match(reads[1].path, new RegExp(`/channels/kiosk/places/${selected}\\?`));
    assert.equal(await readPortalMapDestination({...searchOptions,placeId:selected,fetchImpl:fetcher(false)}), null);
    assert.equal(await readPortalMapDestination({...searchOptions,placeId:'not-a-place',fetchImpl:fetcher(true)}), null);
    assert.equal(reads.length, 4);
});

test('falls back for offline, disabled, unpublished, expired, or superseded searches', async () => {
    const unavailable = api({ releaseId: null });
    const disabled = api({ search: false });
    const stale = api({ expiresAt: 1400 });
    assert.equal(await readPortalMapSearch({ ...searchOptions, fetchImpl: unavailable.fetchImpl }), null);
    assert.equal(await readPortalMapSearch({ ...searchOptions, fetchImpl: disabled.fetchImpl }), null);
    assert.equal(await readPortalMapSearch({ ...searchOptions, fetchImpl: stale.fetchImpl }), null);
    assert.deepEqual([unavailable.reads.length, disabled.reads.length, stale.reads.length], [1, 1, 2]);
    assert.equal(await readPortalMapSearch({ ...searchOptions, fetchImpl: async () => { throw new TypeError('offline'); } }), null);

    const controller = new AbortController();
    const pending = api({ items: [place(1, 'Cà phê', ref('coffee'))] });
    const superseded = readPortalMapSearch({ ...searchOptions, signal: controller.signal, fetchImpl: async (path, request) => {
        const result = await pending.fetchImpl(path, request);
        if (!path.endsWith('/bootstrap')) controller.abort();
        return result;
    } });
    assert.equal(await superseded, null);
    assert.equal(pending.reads[1].request.signal, controller.signal);
});

test('restarts the pinned search once when the published release changes', async () => {
    const first = api();
    const second = api({ releaseId: id(21), items: [place(1, 'Cà phê', ref('coffee'))] });
    let changed = false;
    const result = await readPortalMapSearch({ ...searchOptions, fetchImpl: async (path, request) => {
        if (changed) return second.fetchImpl(path, request);
        if (path.endsWith('/bootstrap')) return first.fetchImpl(path, request);
        assert.equal(request.headers.get('X-Portal-Release'), id(20));
        changed = true;
        return Response.json({ code: 'RELEASE_CHANGED' }, { status: 409 });
    } });
    assert.equal(result.items[0].id, id(1));
    assert.equal(second.reads.length, 2);
    assert.equal(second.reads[1].request.headers.get('X-Portal-Release'), id(21));
});

function element(tag) {
    return { tag, children: [], style: {}, attributes: {}, textContent: '', listeners: {},
        append(...children) { this.children.push(...children); },
        setAttribute(name, value) { this.attributes[name] = value; },
        addEventListener(name, listener) { this.listeners[name] = listener; },
        set innerHTML(_) { assert.fail('HTML must not be parsed'); } };
}

test('renders API labels as text and uses fixed viewer links for catalog-only results', () => {
    const malicious = '<img src=x onerror=alert(1)>';
    const mapObject = object('map', 'Địa điểm trên bản đồ');
    const rows = merge([place(1, malicious, ref('map')), place(2, 'Cà phê & trà', null)], [mapObject]);
    const selected = [];
    let current = true;
    const root = renderPortalMapSearch({ createElement: element }, rows, {
        site: 'test-site', channel: 'kiosk', onSelect: row => selected.push(row.object), canActivate: () => current
    });
    const [button, section] = root.children;
    assert.equal(button.tag, 'button');
    assert.equal(button.children[0].textContent, malicious);
    button.listeners.click();
    assert.deepEqual(selected, [mapObject]);
    assert.equal(section.children[0].textContent, 'Kết quả danh mục');
    const link = section.children[1];
    assert.equal(link.tag, 'a');
    assert.equal(link.href, `/viewer-v3?place=${id(2)}&site=test-site&channel=kiosk`);
    assert.equal(link.children[0].textContent, 'Cà phê & trà');
    current = false;
    button.listeners.click();
    assert.deepEqual(selected, [mapObject]);
    let blocked = false;
    link.listeners.click({ preventDefault: () => { blocked = true; } });
    assert.equal(blocked, true);
});
