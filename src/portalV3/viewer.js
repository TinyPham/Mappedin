// @ts-check

import { createPortalV3Client, isPortalChannel, isPortalPlaceId, PortalV3ClientError } from './publicClient.js';
import { renderCampaignDisplay } from './campaignDisplay.js';
import {hasMetricsConsent,setMetricsConsent,recordInteraction} from './metrics.js';
import { mountPlaceGallery } from './gallery.js';
import { createBookingTracker } from './bookingTracking.js';
import { mountBookingPanel } from './bookingPanel.js';
import { mountServiceAvailability } from './serviceAvailability.js';

/** @typedef {import('./publicClient.js').PortalBootstrap} PortalBootstrap */
/** @typedef {import('./publicClient.js').PublicPlace} PublicPlace */
/** @typedef {import('./publicClient.js').PlaceDetail} PlaceDetail */
/** @typedef {import('./publicClient.js').Campaign} Campaign */
/** @typedef {import('./publicClient.js').PlaceLinkCandidate} PlaceLinkCandidate */
/** @typedef {{place?: PlaceDetail, message?: string, candidates?: PlaceLinkCandidate[]}} DetailState */

/** @type {(container: HTMLElement, options: { items: PlaceDetail['gallery'], legacyUrl: string | null, intervalMs: number, locale: string }) => () => void} */
const mountGallery = /** @type {typeof mountGallery} */ (/** @type {unknown} */ (mountPlaceGallery));

const currentUrl = new URL(window.location.href);
const site = currentUrl.searchParams.get('site') ?? 'default';
const requestedChannel = currentUrl.searchParams.get('channel') ?? 'web';
const channel = isPortalChannel(requestedChannel) ? requestedChannel : null;
const selected = currentUrl.searchParams.get('place');
const activeRoute = currentUrl.searchParams.get('route') === 'active';
const requestedZoom = currentUrl.searchParams.get('zoom');
const zoom = requestedZoom?.trim() && Number.isFinite(Number(requestedZoom)) ? Number(requestedZoom) : undefined;
const countFormat = new Intl.NumberFormat('vi-VN');
const hourFormat = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit' });

/** @param {string} id */
const node = id => /** @type {HTMLElement} */ (document.getElementById(`viewer-${id}`));
const form = node('search');
const query = /** @type {HTMLInputElement} */ (node('query'));
const type = /** @type {HTMLSelectElement} */ (node('type'));
const openNow = /** @type {HTMLInputElement} */ (node('open'));
const offer = /** @type {HTMLInputElement} */ (node('offer'));
const more = /** @type {HTMLButtonElement} */ (node('more'));
const detailBody = node('detail-body');
const detailTitle = node('detail-title');
const detailPanel = node('details');
const results = node('results');
const resultsMessage = node('results-message');
const items = node('items');

/** @type {PortalBootstrap | undefined} */
let bootstrap;
/** @type {AbortController | undefined} */
let inFlight;
/** @type {string | null} */
let nextCursor = null;
/** @type {PublicPlace[]} */
let places = [];
/** @type {(() => void) | undefined} */
let unmountGallery;
/** @type {(() => void)[]} */
const unmountAvailability = [];

/** @template {keyof HTMLElementTagNameMap} K @param {K} tag @param {string} text @param {string} [className] */
function element(tag, text, className) {
    const el = document.createElement(tag);
    el.textContent = text;
    if (className) el.className = className;
    return el;
}

/** @param {string | null} place @param {string} [targetChannel] */
function viewerHref(place, targetChannel = channel ?? 'web') {
    const params = new URLSearchParams(currentUrl.searchParams);
    params.set('site', site);
    params.set('channel', targetChannel);
    if (place) params.set('place', place);
    else params.delete('place');
    return `?${params}`;
}

/** @param {string} message @param {boolean} [retry] */
function notice(message, retry = false) {
    node('notice').hidden = !message;
    node('notice-message').textContent = message;
    node('retry').hidden = !retry;
}

/** @param {string | null} value */
function externalHref(value) {
    if (!value || !/^https?:\/\/[^/?#]+/i.test(value) || /[\s\u0000-\u001f\u007f\\]/u.test(value)) return null;
    try {
        const url = new URL(value);
        if (url.hostname && !url.username && !url.password) return url.href;
    } catch { /* Omit malformed links. */ }
    return null;
}

/** @param {string} label @param {string} href */
function externalLink(label, href) {
    const link = element('a', label);
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
}

/** @param {Campaign[]} campaigns @param {HTMLElement} container */
function showCampaigns(campaigns, container) {
    const badges = campaigns.map(badge => ({ ...badge, imageUrl: badge.imageUrl ?? undefined,
        // The content preview shows all published campaigns unless a map zoom is supplied.
        minZoom: zoom === undefined ? undefined : badge.minZoom,
        maxZoom: zoom === undefined ? undefined : badge.maxZoom }));
    renderCampaignDisplay(container, { badges, activeRoute, channel: channel ?? undefined, zoom });
    return container.childElementCount > 0;
}

const openingLabels = { open: 'Đang mở cửa', closed: 'Đã đóng cửa', 'closing-soon': 'Sắp đóng cửa', unknown: 'Chưa rõ giờ mở cửa' };

/** @param {PublicPlace['openingStatus']} status */
function statusLabel(status) {
    const label = element('span', openingLabels[status.state], 'status-chip');
    label.dataset.state = status.state;
    return label;
}

/** @param {import('./publicClient.js').PublicService[]} services
 * @param {{client:ReturnType<typeof createPortalV3Client>, bookings?:ReturnType<typeof createBookingTracker>, releaseId:string|null}} [publication] */
function showServices(services, publication) {
    const container=node('service-list');
    for (const dispose of unmountAvailability.splice(0)) dispose();
    container.replaceChildren();
    node('services').hidden=services.length===0;
    for(const service of services) {
        const card=element('article','','place-entry');
        card.append(element('h3',service.name));
        if(service.description) card.append(element('p',service.description));
        const described=service.resources.filter(resource=>resource.capacity!==undefined || resource.parkingFeatures?.evCharging || resource.parkingFeatures?.accessible);
        if(described.length) {
            const list=element('ul','');
            for(const resource of described) {
                const labels=[resource.label];
                if(resource.capacity!==undefined) labels.push(`Sức chứa thiết kế ${resource.capacity}`);
                if(resource.parkingFeatures?.evCharging) labels.push('Có sạc xe điện');
                if(resource.parkingFeatures?.accessible) labels.push('Có chỗ đỗ hỗ trợ tiếp cận');
                list.append(element('li',labels.join(' · ')));
            }
            card.append(list);
        }
        if (service.hotel?.amenities.length) {
            const amenities = element('ul', '');
            amenities.setAttribute('aria-label', 'Tiện nghi khách sạn');
            for (const amenity of service.hotel.amenities) amenities.append(element('li', amenity));
            card.append(amenities);
        }
        const lobby = service.hotel?.lobby;
        if (lobby) {
            card.append(placeLink(lobby.id, lobby.name ? `Xem sảnh · ${lobby.name}` : 'Xem thông tin sảnh'));
            if (lobby.canNavigate) {
                const route = element('a', 'Chỉ đường đến sảnh');
                route.href = `/map-v3?${new URLSearchParams({portalContent:'v3',portalSite:site,
                    portalDestination:lobby.id,portalChannel:channel??'web'})}`;
                route.dataset.metric = 'route-request';
                route.dataset.entityId = lobby.id;
                card.append(route);
            }
        } else if (service.type === 'hotel') {
            for (const [index, placeId] of service.placeIds.entries()) {
                card.append(placeLink(placeId, service.placeIds.length === 1 ? 'Xem vị trí khách sạn' : `Xem vị trí khách sạn ${index + 1}`));
            }
        }
        for(const action of service.actions) {
            const authorized=externalHref(action.url);
            if (!authorized) continue;
            if (action.kind !== 'external-booking') card.append(externalLink(action.label,authorized));
            else if (publication?.bookings && publication.releaseId && authorized.startsWith('https://')) {
                const tracker = publication.bookings.forAction({ serviceId: service.id, actionKey: action.key });
                mountBookingPanel(card, { label: action.label, serviceId: service.id, expectedUrl: authorized, releaseId: publication.releaseId, tracker });
            }
        }
        if(publication && ['parking','hotel'].includes(service.type)) {
            const { client, releaseId } = publication;
            const dispose = mountServiceAvailability(card, service, (dates, signal) => client.readAvailability(service.id, dates, { releaseId, signal }));
            unmountAvailability.push(dispose);
        }
        container.append(card);
    }
}

/** @param {PortalBootstrap} release @param {string} key */
const typeLabel = (release, key) => release.placeTypes.find(entry => entry.key === key)?.label || 'Địa điểm';

/** @param {string} id @param {string} name */
function placeLink(id, name) {
    const link = element('a', name || 'Địa điểm chưa có tên', 'place-entry__link');
    link.href = viewerHref(id);
    link.dataset.entityId = id;
    if (id === selected?.toLowerCase()) link.setAttribute('aria-current', 'page');
    return link;
}

/** @param {PortalBootstrap} release */
function renderPlaces(release) {
    const fragment = document.createDocumentFragment();
    for (const place of places) {
        const row = element('li', '', 'place-entry');
        const info = [typeLabel(release, place.type), place.floorLabel || place.floorId, place.brand].filter(Boolean);
        const link = placeLink(place.id, place.name);
        if (place.nameLocale) link.lang = place.nameLocale;
        row.append(link, element('p', info.join(' · '), 'place-entry__meta'), statusLabel(place.openingStatus));
        fragment.append(row);
    }
    items.replaceChildren(fragment);
}

/** @param {string} label @param {string | HTMLElement} value @param {HTMLElement} list */
function detailFact(label, value, list) {
    const description = element('dd', typeof value === 'string' ? value : '');
    if (typeof value !== 'string') description.append(value);
    const row = element('div', '', 'detail-fact');
    row.append(element('dt', label), description);
    list.append(row);
}

function clearDetails() {
    unmountGallery?.();
    unmountGallery = undefined;
    detailBody.replaceChildren();
    detailPanel.hidden = true;
}

/** @param {DetailState} detail @param {PortalBootstrap} release @param {boolean} focus */
function renderDetail(detail, release, focus) {
    clearDetails();
    detailPanel.hidden = false;
    const back = /** @type {HTMLAnchorElement} */ (node('back'));
    back.href = viewerHref(null);
    const { place, message, candidates } = detail;
    detailTitle.textContent = place?.name || 'Chi tiết địa điểm';
    detailTitle.lang = place?.nameLocale || 'vi';
    if (!place) {
        detailBody.append(element('p', message ?? 'Không tìm thấy địa điểm.'));
        if (candidates?.length) {
            const choices = element('ul', '', 'place-list');
            for (const candidate of candidates) {
                const row = element('li', '', 'place-entry');
                row.append(placeLink(candidate.id, candidate.name));
                if (candidate.floorLabel) row.append(element('p', candidate.floorLabel, 'place-entry__meta'));
                choices.append(row);
            }
            detailBody.append(choices);
        }
        if (focus) detailTitle.focus();
        return;
    }

    const gallery = element('div', '', 'detail-gallery');
    detailBody.append(gallery);
    unmountGallery = mountGallery(gallery, { items: place.gallery, legacyUrl: place.legacyImage,
        intervalMs: release.galleryIntervalMs, locale: 'vi' });
    if (place.description) {
        const description = element('p', place.description, 'place-description');
        if (place.descriptionLocale) description.lang = place.descriptionLocale;
        detailBody.append(description);
    }

    const facts = element('dl', '', 'detail-facts');
    detailFact('Loại địa điểm', typeLabel(release, place.type), facts);
    detailFact('Tầng', place.floorLabel || place.floorId || 'Chưa cập nhật', facts);
    if (place.brand) detailFact('Thương hiệu', place.brand, facts);
    const opening = element('div', '');
    opening.append(statusLabel(place.openingStatus));
    const change = Date.parse(place.openingStatus.nextChangeAt ?? '');
    if (Number.isFinite(change) && ['open', 'closing-soon'].includes(place.openingStatus.state)) {
        opening.append(element('span', `Đóng cửa lúc ${hourFormat.format(change)}`, 'opening-time'));
    }
    if (place.legacyHours && place.openingStatus.state === 'unknown') {
        opening.append(element('span', place.legacyHours, 'opening-time'));
    }
    detailFact('Giờ hoạt động', opening, facts);
    if (place.phone) {
        const phone = place.phone.replace(/[().\s-]/g, '');
        const contact = element('a', place.phone);
        if (/^\+?\d{3,20}$/.test(phone)) contact.href = `tel:${phone}`;
        detailFact('Điện thoại', contact.href ? contact : place.phone, facts);
    }
    const website = externalHref(place.website);
    if (website) detailFact('Trang web', externalLink('Mở trang web', website), facts);
    for (const feature of place.extras) {
        if (feature.kind === 'link') {
            const href = externalHref(String(feature.value));
            if (href) detailFact(feature.label, externalLink(`Mở ${feature.label}`, href), facts);
        } else {
            const value = typeof feature.value === 'boolean' ? (feature.value ? 'Có' : 'Không') : String(feature.value);
            detailFact(feature.label, value, facts);
        }
    }
    detailBody.append(facts);
    const promotions = element('div', '');
    if (showCampaigns(place.badges, promotions)) {
        detailBody.append(element('h3', 'Ưu đãi tại địa điểm'), promotions);
    }
    if (focus) detailTitle.focus();
}

/** @param {unknown} error @param {string} code */
const isCode = (error, code) => error instanceof PortalV3ClientError && error.code === code;

/** @param {ReturnType<typeof createPortalV3Client>} client @param {import('./publicClient.js').PortalRequest} request @returns {Promise<DetailState>} */
async function readDetail(client, request) {
    if (!isPortalPlaceId(selected)) return { message: 'Liên kết địa điểm không hợp lệ.' };
    try {
        const link = await client.resolvePlaceLink({ place: selected }, request);
        if (link.state === 'ambiguous') return { message: 'Chọn địa điểm bạn muốn xem.', candidates: link.candidates };
        if (link.state === 'retired') return { message: 'Địa điểm này đã ngừng hiển thị.' };
        if (link.state === 'resolved' && link.candidates.length === 1) {
            return { place: await client.getPlace(link.candidates[0].id, request) };
        }
    } catch (error) {
        if (isCode(error, 'RELEASE_CHANGED') || request.signal?.aborted) throw error;
        if (!isCode(error, 'NOT_FOUND')) return { message: 'Không tải được chi tiết địa điểm. Vui lòng tải lại trang.' };
    }
    return { message: 'Không tìm thấy địa điểm.' };
}

/** @param {ReturnType<typeof createPortalV3Client>} client */
function start(client) {
    /** @type {Storage | undefined} */
    let storage;
    try { storage = window.sessionStorage; } catch { /* Some browser modes disable storage. */ }
    const bookings = channel ? createBookingTracker({ client, site, channel, storage }) : undefined;
    const impressions = new Set();
    /** @type {IntersectionObserver | undefined} */
    let campaignObserver;
    /** @type {ReturnType<typeof getFilters> | undefined} */
    let committedFilters;
    const initialType = currentUrl.searchParams.get('type') ?? '';
    query.value = (currentUrl.searchParams.get('q') ?? '').slice(0, 160);
    openNow.checked = currentUrl.searchParams.get('openNow') === 'true';
    offer.checked = !activeRoute && currentUrl.searchParams.get('offer') === 'true';

    function getFilters() {
        return { q: query.value.trim(), type: type.value || (!bootstrap ? initialType : ''), openNow: openNow.checked,
            offer: !activeRoute && offer.checked };
    }

    /** @param {ReturnType<typeof getFilters>} filters */
    function shareFilters(filters) {
        for (const [key, value] of Object.entries(filters)) {
            if (value) currentUrl.searchParams.set(key, String(value));
            else currentUrl.searchParams.delete(key);
        }
        window.history.replaceState(null, '', currentUrl);
    }

    async function load({ append = false, reset = false, focus = false } = {}) {
        const cursor = append ? nextCursor : null;
        const previous = bootstrap;
        const filters = (append ? committedFilters : undefined) ?? getFilters();
        inFlight?.abort();
        const ticket = new AbortController();
        inFlight = ticket;
        const { signal } = ticket;
        more.disabled = true;
        if (previous) {
            notice('');
            resultsMessage.textContent = 'Đang tải địa điểm…';
            results.setAttribute('aria-busy', 'true');
        } else notice('Đang tải nội dung…');

        try {
            const { bootstrap: release, data } = await client.readPublished(async (current, request) => {
                const criteria = { ...filters, offer: filters.offer && current.capabilities.campaigns,
                    type: current.placeTypes.some(entry => entry.key === filters.type) ? filters.type : '' };
                const lookup = criteria.q && current.capabilities.search ? client.search : client.listPlaces;
                const pageCursor = current.releaseId === previous?.releaseId ? cursor : null;
                let continued = Boolean(pageCursor);
                const page = lookup({ ...criteria, cursor: pageCursor ?? undefined }, request).catch(error => {
                    if (!pageCursor || !isCode(error, 'CURSOR_EXPIRED')) throw error;
                    continued = false;
                    return lookup(criteria, request);
                });
                const promotions = current.capabilities.campaigns && !activeRoute
                    ? client.listCampaigns(request).catch(error => {
                        if (isCode(error, 'RELEASE_CHANGED') || signal.aborted) throw error;
                        return null;
                    }) : null;
                const detail = selected === null ? null : readDetail(client, request);
                const services = current.capabilities.services && !activeRoute ? client.listServices(request).catch(error => {
                    if (isCode(error, 'RELEASE_CHANGED') || signal.aborted) throw error;
                    return [];
                }) : [];
                const [list, campaigns, selection, serviceList] = await Promise.all([page, promotions, detail, services]);
                return { list, campaigns, selection, serviceList, continued, criteria };
            }, { bootstrap: reset ? undefined : previous, signal });
            if (inFlight !== ticket || signal.aborted) return;

            bootstrap = release;
            results.hidden = !data;
            form.hidden = !data || !release.capabilities.search;
            node('offer-label').hidden = !release.capabilities.campaigns || activeRoute;
            if (!data) {
                resetContent();
                notice('Kênh này chưa có bản phát hành.', true);
                return;
            }

            notice('');
            committedFilters = data.criteria;
            shareFilters(data.criteria);
            updateChannelLinks();
            const releaseChanged = previous?.releaseId !== release.releaseId;
            if (releaseChanged || reset) {
                type.replaceChildren(new Option('Tất cả', ''), ...release.placeTypes.map(entry => new Option(entry.label, entry.key)));
                type.value = data.criteria.type;
            }
            if (!release.capabilities.campaigns) offer.checked = false;
            const merged = data.continued ? [...places, ...data.list.items] : data.list.items;
            places = [...new Map(merged.map(place => [place.id, place])).values()];
            nextCursor = data.list.nextCursor;
            renderPlaces(release);
            const filtered = data.criteria.q || data.criteria.type || data.criteria.openNow || data.criteria.offer;
            resultsMessage.textContent = data.list.total > 0 ? `${countFormat.format(data.list.total)} địa điểm`
                : filtered ? 'Không tìm thấy địa điểm phù hợp.' : 'Bản phát hành này chưa có địa điểm.';
            if (cursor && !data.continued) resultsMessage.prepend('Kết quả đã được cập nhật. ');
            more.hidden = !nextCursor;
            node('campaigns').hidden = !showCampaigns(data.campaigns?.items ?? [], node('campaign-list'));
            showServices(data.serviceList, { client, bookings, releaseId: release.releaseId });
            if (data.selection) renderDetail(data.selection, release, focus);
            observeCampaigns();
        } catch {
            if (inFlight !== ticket || signal.aborted) return;
            bootstrap = undefined;
            resetContent();
            notice('Không tải được nội dung. Vui lòng thử lại.', true);
        } finally {
            if (inFlight === ticket) {
                ticket.abort();
                results.removeAttribute('aria-busy');
                more.disabled = false;
            }
        }
    }

    function resetContent() {
        campaignObserver?.disconnect();
        nextCursor = null;
        showServices([]);
        places = [];
        items.replaceChildren();
        more.hidden = true;
        form.hidden = true;
        results.hidden = true;
        node('campaign-list').replaceChildren();
        node('campaigns').hidden = true;
        clearDetails();
    }

    const consent=/** @type {HTMLInputElement} */ (node('metrics-consent'));
    if(consent) {
        consent.checked=hasMetricsConsent();
        consent.addEventListener('change',()=>{setMetricsConsent(consent.checked);observeCampaigns();});
    }
    /** @param {string} kind @param {string=} entityId */
    const metric=(kind,entityId)=>recordInteraction({site,channel,releaseId:bootstrap?.releaseId,kind,entityId});
    function observeCampaigns() {
        campaignObserver?.disconnect();
        const releaseId = bootstrap?.releaseId;
        if (!releaseId || !hasMetricsConsent() || typeof IntersectionObserver !== 'function') return;
        campaignObserver = new IntersectionObserver((entries, observer) => {
            if (bootstrap?.releaseId !== releaseId || !hasMetricsConsent()) return;
            for (const entry of entries) {
                const target = /** @type {HTMLElement} */ (entry.target);
                const id = target.dataset.campaignId;
                if (entry.intersectionRatio < 0.5 || !target.isConnected || !id) continue;
                observer.unobserve(target);
                const key = `${releaseId}/${id}`;
                if (impressions.has(key)) continue;
                impressions.add(key);
                metric('campaign-impression', id);
            }
        }, { threshold: 0.5 });
        for (const badge of document.querySelectorAll('[data-campaign-id]')) campaignObserver.observe(badge);
    }
    document.addEventListener('click',event=>{
        if(!(event.target instanceof Element)) return;
        const link=event.target.closest('a');
        if(!link)return;
        if(link.dataset.metric==='booking-referral'||link.dataset.metric==='route-request') metric(link.dataset.metric,link.dataset.entityId);
        else if(link.matches('.campaign-display__link')) {
            const badge=/** @type {HTMLElement | null} */ (link.closest('[data-campaign-id]'));
            metric('campaign-open',badge?.dataset.campaignId);
        } else if(link.matches('.place-entry__link')) metric('place-open',link.dataset.entityId);
    });
    form.addEventListener('submit', event => {
        event.preventDefault();
        if(query.value.trim()) metric('search');
        void load();
    });
    more.addEventListener('click', () => { if (nextCursor) void load({ append: true }); });
    node('retry').addEventListener('click', () => void load({ reset: true, focus: selected !== null }));
    void load({ focus: selected !== null });
}

function updateChannelLinks() {
    for (const link of document.querySelectorAll('a[data-viewer-channel]')) {
        const anchor = /** @type {HTMLAnchorElement} */ (link);
        anchor.href = viewerHref(selected, anchor.dataset.viewerChannel);
        if (anchor.dataset.viewerChannel === channel) anchor.setAttribute('aria-current', 'page');
    }
}

node('route').hidden = !activeRoute;
updateChannelLinks();
try {
    if (!channel) notice('Kênh hiển thị không hợp lệ. Chọn một kênh ở trên.');
    else start(createPortalV3Client({ site, channel }));
} catch {
    notice('Địa chỉ trang tra cứu không hợp lệ.');
}
