import assert from 'node:assert/strict';
import test from 'node:test';
import { rankPlaces, type SearchPlace } from './search';

const place = (id: string, name: string, extra: Partial<SearchPlace> = {}): SearchPlace =>
    ({ id, name, type: 'shop', ...extra });

test('normalizes Vietnamese accents, đ and punctuation across searchable fields', () => {
    const lounge = place('lounge', 'Phòng chờ Đà Nẵng', {
        type: 'Dịch vụ', description: 'Có ghế ngả', synonyms: ['Khu nghỉ'], brand: 'Hàng Không Việt Nam',
    });
    for (const query of [' PHONG—CHO / DA.NANG ', 'ĐÀ NẴNG', 'dịch vụ', 'ghe nga', 'khu-nghi', 'hang khong', 'phòng việt']) {
        assert.deepEqual(rankPlaces([lounge], query), [lounge], query);
    }
    assert.deepEqual(rankPlaces([lounge], 'phong ha noi'), []);
    assert.deepEqual(rankPlaces([lounge], 'nhat'), []);
});

test('prioritizes exact operational A1 matches across punctuation and spacing variants', () => {
    const shop = place('a-shop', 'A1', { badges: [{ priority: 1000, sponsored: true }] });
    const counter = place('z-counter', 'Quầy làm thủ tục A-1', { type: 'check-in', operational: true, codes: ['A 1'] });
    const other = place('other', 'Quầy làm thủ tục A10', { type: 'check-in', operational: true, codes: ['A10'] });
    for (const query of ['A1', 'a – 1', 'a 1', 'A.1']) {
        assert.deepEqual(rankPlaces([shop, other, counter], query), [counter, shop]);
    }
    assert.deepEqual(rankPlaces([other, counter], 'QUAY LAM THU TUC A–1'), [counter]);
    const unlisted = place('unlisted', 'Quầy B-2', { operational: true });
    assert.deepEqual(rankPlaces([unlisted], 'B2'), [unlisted]);
    const exactShop = place('exact-shop', 'Nhà vệ sinh');
    const synonym = place('ops', 'Tiện ích', { synonyms: ['Nhà vệ sinh'], operational: true });
    assert.deepEqual(rankPlaces([exactShop, synonym], 'nha ve sinh'), [synonym, exactShop]);
});

test('rank changes from a campaign only within equal organic relevance', () => {
    const exact = place('exact', 'Cà phê');
    const longer = place('longer', 'Cà phê Sân Bay');
    const promoted = place('promoted', 'Sân Bay', { description: 'Cà phê', badges: [{ priority: 1_000_000, sponsored: true }] });
    const irrelevant = place('irrelevant', 'Đổi tiền', { badges: [{ priority: 1_000_000, sponsored: true }] });
    assert.deepEqual(rankPlaces([promoted, irrelevant, longer, exact], 'ca phe'), [exact, longer, promoted]);
});

test('caps commercial priority, never stacks badges, and resolves ties by ID', () => {
    const repeated = place('e-repeated', 'Cà phê', { badges: Array.from({ length: 20 }, () => ({ priority: 1, sponsored: true })) });
    const medium = place('d-medium', 'Cà phê', { badges: [{ priority: 3 }] });
    const capped = place('a-capped', 'Cà phê', { badges: [{ priority: 100 }] });
    const over = place('b-over', 'Cà phê', { badges: [{ priority: 100_000, sponsored: true }] });
    const plain = place('f-plain', 'Cà phê', { badges: [{ priority: Number.NaN }, { priority: -20 }] });
    const noBadge = place('g-none', 'Cà phê');
    const items = Object.freeze([noBadge, over, plain, repeated, medium, capped]);
    assert.deepEqual(rankPlaces(items, 'ca phe'), [capped, over, medium, repeated, plain, noBadge]);
    assert.equal(items[0], noBadge);
});

test('applies floor and open-now filters, including for blank browsing queries', () => {
    const open = place('b-open', 'Cà phê', { floorId: 'F1', openingStatus: { state: 'open' } });
    const closed = place('a-closed', 'Cà phê', { floorId: 'F1', openingStatus: { state: 'closed' } });
    const unknown = place('c-unknown', 'Cà phê', { floorId: 'F1', openingStatus: { state: 'unknown' } });
    const other = place('d-other', 'Cà phê', { floorId: 'F2', openingStatus: { state: 'open' } });
    const noFloor = place('e-no-floor', 'Cà phê');
    const closingSoon = place('f-closing', 'Cà phê', { floorId: 'F1', openingStatus: { state: 'closing-soon' } });
    const items = [other, open, noFloor, unknown, closed, closingSoon];
    assert.deepEqual(rankPlaces(items, 'ca phe', { floorId: 'F1', openNow: true }), [open, closingSoon]);
    assert.deepEqual(rankPlaces(items, '\t — ! ', { floorId: 'F1' }), [closed, open, unknown, closingSoon]);
    assert.deepEqual(rankPlaces(items, '', { openNow: true }), [open, other, closingSoon]);
    assert.deepEqual(rankPlaces(items, '', { floorId: null }), [closed, open, unknown, other, noFloor, closingSoon]);
    assert.deepEqual(rankPlaces([], 'ca phe'), []);
});
test('recognizes a one-character typo in a descriptive word, without merging location codes',()=>{
    const items=[{id:'coffee',name:'Coffee Station',type:'shop'},{id:'a10',name:'Cửa A10',type:'gate'}];
    assert.deepEqual(rankPlaces(items,'cofee').map(row=>row.id),['coffee']);
    assert.deepEqual(rankPlaces(items,'A1'),[]);
});

test('ranks places with null optional fields from the public projection',()=>{
    const items=[{id:'door',name:'Cửa ra vào sảnh A1',type:'poi',brand:null,floorId:null}];
    assert.deepEqual(rankPlaces(items,'A1').map(row=>row.id),['door']);
});
