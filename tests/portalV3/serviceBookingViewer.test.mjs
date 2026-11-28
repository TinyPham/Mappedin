import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { getChromium } from '../e2e/wp02BrowserRuntime.mjs';

const enabled = process.env.WP33_35_BROWSER_TEST === '1';
const origin = 'http://localhost';
const api = '/api/v1/sites/ltia/channels/web';
const id = value => `aaaaaaa${value}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`;
const releaseId = id(1), parkingId = id(2), hotelId = id(3), lobbyId = id(4), bookingId = id(5);
const asOf = '2026-11-26T02:00:00.000Z';
const expiresAt = '2026-11-26T02:30:00.000Z';
const action = { key: 'booking', kind: 'external-booking', label: 'Đặt chỗ tại đối tác', url: 'https://airport-hotel.test/reservations' };
const garage = { id: parkingId, type: 'parking', name: 'Nhà xe T1', description: '', placeIds: [], actions: [],
    availability: { status: 'unknown' }, resources: [
        { key: 'east', label: 'Khu Đông', kind: 'zone', parentKey: 'p1', parkingFeatures: { evCharging: true, accessible: true } },
        { key: 'p1', label: 'Tầng P1', kind: 'floor' }, { key: 'p2', label: 'Tầng P2', kind: 'floor' },
    ] };
const hotel = { id: hotelId, type: 'hotel', name: 'Khách sạn nhà ga', description: '', placeIds: [lobbyId], actions: [action],
    availability: { status: 'unknown' }, resources: [
        { key: 'twin', label: 'Phòng đôi', kind: 'room-type' }, { key: 'suite', label: 'Phòng Suite', kind: 'room-type' },
        { key: 'family', label: 'Phòng gia đình', kind: 'room-type' },
    ] };

let browser;
test.before(async () => { if (enabled) browser = await getChromium().launch({ channel: 'chrome', headless: true, args: ['--disable-background-networking'] }); });
test.after(async () => { await browser?.close(); });

async function openFixture(t, handle, { clock, services = () => [garage, hotel] } = {}) {
    const page = await browser.newPage({ viewport: { width: 360, height: 760 } });
    t.after(() => page.close());
    page.setDefaultTimeout(5_000);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    t.after(() => assert.deepEqual(pageErrors, []));
    if (clock) await page.clock.install({ time: new Date(clock) });
    const context = page.context();
    await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname === '/viewer-v3') return route.fulfill({ contentType: 'text/html',
            body: await readFile(new URL('../../main/html/portal-v3.html', import.meta.url), 'utf8') });
        if (/^\/src\/portalV3\/[a-zA-Z]+\.(?:js|css)$/.test(url.pathname)) {
            const contentType = url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript';
            return route.fulfill({ contentType, body: await readFile(new URL(`../..${url.pathname}`, import.meta.url), 'utf8') });
        }
        if (url.pathname === `${api}/bootstrap`) return route.fulfill({ json: { apiVersion: 1, siteId: 'ltia', channel: 'web', releaseId,
            revision: 1, languages: ['vi'], placeTypes: [], galleryIntervalMs: 5000,
            capabilities: { places: true, search: true, campaigns: false, services: true } } });
        if (url.pathname === `${api}/places`) return route.fulfill({ json: { releaseId, items: [], total: 0, asOf, expiresAt, nextCursor: null } });
        if (url.pathname === `${api}/services`) return route.fulfill({ json: { releaseId, items: services() } });
        if (url.pathname.startsWith(api + '/')) return handle(route, url);
        return route.fulfill({ status: 404, body: '' });
    });
    await page.goto(`${origin}/viewer-v3?site=ltia`);
    return page;
}

test('tracks a booking across reload, preserves scope and renders the authoritative cancellation result', { skip: !enabled }, async t => {
    const calls = [];
    const intent = { id: bookingId, serviceId: hotelId, actionKey: action.key, status: 'pending', handoffAt: asOf, expiresAt };
    const page = await openFixture(t, async route => {
        const req = route.request();
        if (req.url().endsWith(`${parkingId}/availability`)) {
            return route.fulfill({ json: { releaseId, serviceId: parkingId, asOf, readings: [], total: { status: 'unknown' } } });
        }
        const headers = req.headers();
        calls.push({ method: req.method(), session: headers['x-booking-session'], body: req.postDataJSON() });
        if (calls.length === 1) return route.abort('failed');
        if (req.url().endsWith('/bookings')) return route.fulfill({ json: { intent, url: action.url } });
        if (req.url().endsWith('/cancel')) intent.status = 'expired';
        return route.fulfill({ json: { intent } });
    });
    const opener = page.getByRole('button', { name: action.label });
    const partner = page.getByRole('link', { name: 'Tiếp tục đến website đối tác' });
    await opener.waitFor();
    assert.equal(await partner.count(), 0);
    await opener.click();
    await page.getByText('Không thể cập nhật yêu cầu. Vui lòng thử lại.').waitFor();
    await page.reload();
    await opener.click();
    await partner.waitFor();
    assert.deepEqual(calls[0], calls[1]);
    assert.equal(await partner.getAttribute('href'), action.url);
    assert.equal(await partner.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await partner.getAttribute('data-entity-id'), hotelId);
    await page.reload();
    await page.getByText(/Yêu cầu đang chờ/).waitFor();
    assert.equal(calls[2].method, 'GET');
    assert.equal(calls[2].session, calls[0].session);
    await page.getByRole('button', { name: 'Hủy yêu cầu' }).click();
    await page.getByText('Yêu cầu đặt chỗ đã hết hạn.').waitFor();
    assert.equal(calls[3].method, 'POST');
    assert.equal(await partner.count(), 0);
    intent.status = 'confirmed';
    await page.getByRole('button', { name: 'Cập nhật trạng thái' }).click();
    await page.getByText(/Đối tác đã xác nhận đặt chỗ/).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Hủy yêu cầu' }).count(), 0);
});

test('shows floor-first parking coverage and date-specific PMS inventory, quote terms and unknowns', { skip: !enabled }, async t => {
    const dates = [];
    const page = await openFixture(t, async (route, url) => {
        if (url.pathname.endsWith(`${parkingId}/availability`)) {
            const counts = { total: 47, occupied: 31, available: 10, reserved: 4, unavailable: 1, unknown: 1 };
            return route.fulfill({ json: { releaseId, serviceId: parkingId, asOf,
                readings: [{ status: 'fresh', kind: 'parking', serviceId: parkingId, observedAt: asOf, resourceKey: 'east', data: counts }],
                total: { status: 'partial', data: counts, resourceKeys: ['east'] }, groups: [
                    { resourceKey: 'east', status: 'fresh', data: counts, resourceKeys: ['east'] },
                    { resourceKey: 'p1', status: 'partial', data: counts, resourceKeys: ['east'] },
                    { resourceKey: 'p2', status: 'unknown' },
                ] } });
        }
        const stay = { checkIn: url.searchParams.get('checkIn'), checkOut: url.searchParams.get('checkOut') };
        dates.push(stay);
        const common = { serviceId: hotelId, kind: 'hotel', status: 'fresh', observedAt: asOf };
        return route.fulfill({ json: { releaseId, serviceId: hotelId, asOf, total: null, readings: [
            { ...common, resourceKey: 'twin', data: { ...stay, availableRooms: 2,
                ...(dates.length === 1 && { rateMinor: 6350000, currency: 'VND', rateBasis: 'stay', taxes: 'included',
                    rateExpiresAt: '2026-11-26T02:00:02Z', cancellation: { policy: 'free-until', deadline: '2027-01-05T11:00:00Z' } }) },
                ...(dates.length > 1 && { rateStatus: 'stale' }) },
            { ...common, resourceKey: 'suite', data: { ...stay, availableRooms: 0 } },
        ] } });
    }, { clock: asOf });
    assert.match(await page.getByRole('link', { name: 'Xem vị trí khách sạn' }).getAttribute('href'), new RegExp(`place=${lobbyId}`));
    await page.getByText(/Có sạc xe điện.*Có chỗ đỗ hỗ trợ tiếp cận/).waitFor();
    await page.getByRole('button', { name: 'Xem chỗ còn trống' }).click();
    await page.getByText(/Tầng P2 · Chưa xác định/).waitFor();
    const parkingRows = await page.getByText(/Tầng P[12] ·|Khu Đông · Còn/).allTextContents();
    assert.match(parkingRows[0], /Tầng P1 · Dữ liệu một phần/);
    assert.match(parkingRows[2], /Khu Đông.*4 đã giữ.*1 tạm ngưng.*1 chưa rõ trạng thái/);

    const checkIn = page.getByLabel('Ngày nhận phòng');
    const checkOut = page.getByLabel('Ngày trả phòng');
    const inspect = page.getByRole('button', { name: 'Tra cứu phòng' });
    await checkIn.fill('2027-01-07');
    await checkOut.fill('2027-01-06');
    await inspect.click();
    await page.getByText(/cách nhau từ 1 đến 90 đêm/).waitFor();
    assert.equal(dates.length, 0);
    await checkOut.fill('2027-01-10');
    await inspect.click();
    await page.getByText(/Phòng đôi.*Còn 2 phòng.*cho kỳ lưu trú.*Đã gồm thuế.*Hủy miễn phí đến/).waitFor();
    await page.getByText(/Phòng Suite · Hết phòng/).waitFor();
    await page.getByText(/Phòng gia đình · Chưa xác định/).waitFor();
    await page.clock.runFor(2200);
    await page.getByText(/Phòng đôi.*Còn 2 phòng.*Giá tham khảo đã hết hiệu lực/).waitFor();
    await checkOut.fill('2027-01-09');
    assert.equal(await page.getByText(/Đã gồm thuế/).count(), 0);
    await inspect.click();
    await page.getByText(/Phòng đôi.*Còn 2 phòng.*Giá tham khảo đã hết hiệu lực/).waitFor();
    assert.deepEqual(dates, [{ checkIn: '2027-01-07', checkOut: '2027-01-10' }, { checkIn: '2027-01-07', checkOut: '2027-01-09' }]);
});

test('polls visible parking, expires readings locally and stops when the service cards are replaced', { skip: !enabled }, async t => {
    let requests = 0;
    let publishServices = true;
    let releaseHold;
    const page = await openFixture(t, async route => {
        requests++;
        if (requests > 2) return new Promise(resolve => { releaseHold = resolve; });
        if (requests === 2) return route.fulfill({ status: 503, json: { error: 'Availability fixture offline' } });
        const counts = { total: 62, occupied: 43, available: 19 };
        const reading = { status: 'fresh', kind: 'parking', serviceId: parkingId, resourceKey: 'p1', data: counts,
            observedAt: '2026-11-26T01:58:02.000Z' };
        const total = { status: 'fresh', data: counts, resourceKeys: ['p1'] };
        return route.fulfill({ json: { releaseId, serviceId: parkingId, asOf, readings: [reading], total,
            groups: [{ ...total, resourceKey: 'p1' }] } });
    }, { clock: asOf, services: () => publishServices ? [garage, hotel] : [] });
    const parking = page.getByRole('article').filter({ has: page.getByRole('heading', { name: garage.name }) });
    await parking.scrollIntoViewIfNeeded();
    await parking.getByText(/Tầng P1 · Còn 19/).waitFor();
    assert.equal(requests, 1);
    await page.clock.runFor(2200);
    await parking.getByText(/Tầng P1 · Chưa xác định/).waitFor();
    assert.doesNotMatch(await parking.innerText(), /Còn 19/);
    const nextResponse = page.waitForResponse(res => res.url().includes(`${parkingId}/availability`));
    await page.clock.fastForward(32_000);
    assert.equal((await nextResponse).status(), 503);
    assert.equal(requests, 2);
    assert.doesNotMatch(await parking.innerText(), /Còn 19/);

    try {
        const held = page.waitForRequest(req => req.url().includes(`${parkingId}/availability`));
        await page.clock.fastForward(62_000);
        await held;
        const aborted = page.waitForEvent('requestfailed', req => req.url().includes(`${parkingId}/availability`));
        publishServices = false;
        await page.locator('#viewer-search').evaluate(form => form.requestSubmit());
        await parking.waitFor({ state: 'detached' });
        assert.match((await aborted).failure().errorText, /ABORTED/);
        await page.clock.fastForward(300_000);
        assert.equal(requests, 3);
    } finally {
        releaseHold?.();
    }
});

test('polls the selected hotel stay only while its card is visible', { skip: !enabled }, async t => {
    const requests = [];
    const page = await openFixture(t, async (route, url) => {
        requests.push(url.search);
        return route.fulfill({ json: { releaseId, serviceId: hotelId, asOf, total: null, readings: [] } });
    }, { clock: asOf, services: () => [hotel] });
    const card = page.getByRole('article');
    await card.evaluate(element => {
        const spacer = document.createElement('div');
        spacer.style.height = '150vh';
        element.before(spacer);
    });
    await page.getByLabel('Ngày nhận phòng').fill('2027-01-07');
    await page.getByLabel('Ngày trả phòng').fill('2027-01-09');
    const inspect = page.getByRole('button', { name: 'Tra cứu phòng' });
    await inspect.scrollIntoViewIfNeeded();
    assert.deepEqual(requests, []);

    await inspect.click();
    await card.getByText(/Chưa có dữ liệu khả dụng mới/).waitFor();
    const repeated = page.waitForResponse(res => res.url().includes(`${hotelId}/availability`));
    await page.clock.fastForward(61_000);
    await repeated;
    assert.deepEqual(requests, Array(2).fill('?checkIn=2027-01-07&checkOut=2027-01-09'));

    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForFunction(() => document.querySelector('article').getBoundingClientRect().top > innerHeight);
    await page.clock.runFor(100);
    await page.clock.fastForward(120_000);
    assert.equal(requests.length, 2);
    const resumed = page.waitForResponse(res => res.url().includes(`${hotelId}/availability`));
    await inspect.scrollIntoViewIfNeeded();
    await resumed;
    assert.equal(requests.length, 3);
});
