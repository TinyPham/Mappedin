import { createPortalV3Client } from './publicClient.js';
import { mountPlaceGallery } from './gallery.js';
import { renderCampaignDisplay } from './campaignDisplay.js';
import { recordInteraction } from './metrics.js';

/** @typedef {import('./publicClient.js').PortalBootstrap} PortalBootstrap */
/** @typedef {import('./publicClient.js').PlaceDetail} PlaceDetail */
/** @typedef {import('./publicClient.js').PortalChannel} PortalChannel */
/** @typedef {PlaceDetail['badges']} Campaigns */
/** @typedef {(container: HTMLElement, options: {items: PlaceDetail['gallery'], legacyUrl: string, intervalMs: number, locale: string}) => () => void} MountGallery */

const mountGallery = /** @type {MountGallery} */ (/** @type {unknown} */ (mountPlaceGallery));

const openingLabels = {
    open: ['Đang mở cửa', '#1d4ed8'],
    closed: ['Đã đóng cửa', '#b91c1c'],
    'closing-soon': ['Sắp đóng cửa', '#92400e']
};

/** @param {string | null | undefined} value */
const text = value => value && !/^null$/i.test(value.trim()) ? value.trim() : '';

/**
 * Adds a public-content layer to an already rendered legacy panel.
 * @param {{panel: HTMLElement, legacyId: string, legacyImage?: string | null, linkedFloorsText?: string,
 * site?: string, channel: PortalChannel, locale: string, critical: boolean, getRouteActive: () => boolean,
 * getZoom: () => number | undefined, signal: AbortSignal}} options
 * @returns {() => void} Refreshes campaigns when route visibility or camera zoom changes.
 */
export function mountPortalMapContent({ panel, legacyId, legacyImage, linkedFloorsText,
    site = 'default', channel, locale, critical, getRouteActive, getZoom, signal }) {
    const doc = panel.ownerDocument;
    const view = doc.defaultView;
    /** @param {string} id @returns {HTMLElement | null} */
    const find = id => panel.querySelector(`#${id}`);
    const image = /** @type {HTMLImageElement | null} */ (find('area-image'));
    const galleryHost = find('area-v3-gallery');
    const campaignHost = find('area-v3-campaigns');
    const hoursRow = find('meta-hours-row');
    const phoneRow = find('meta-phone-row');
    const locationRow = find('meta-location-row');
    const metaPanel = find('area-meta-info');
    /** @type {(() => void)[]} */
    const undo = [];
    /** @type {ReturnType<typeof createPortalV3Client> | undefined} */
    let client;
    /** @type {PortalBootstrap | undefined} */
    let bootstrap;
    /** @type {Campaigns} */
    let badges = [];
    let campaignKey = '';
    let placeKey = '';
    /** @type {string | undefined} */
    let routePlaceId;
    let clockOffset = 0;
    /** @type {number | undefined} */
    let timer;

    /** @param {HTMLElement | null} element @param {string} value */
    function setText(element, value) {
        if (!element) return;
        const previous = element.textContent;
        element.textContent = value;
        undo.push(() => { element.textContent = previous; });
    }

    /** @param {HTMLElement | null} element @param {'display'|'color'|'fontStyle'} property @param {string} value */
    function setStyle(element, property, value) {
        if (!element) return;
        const previous = element.style[property];
        element.style[property] = value;
        undo.push(() => { element.style[property] = previous; });
    }

    /** @param {HTMLElement | null} element @param {string} attribute @param {string | null} value */
    function setAttribute(element, attribute, value) {
        if (!element) return;
        const previous = element.getAttribute(attribute);
        if (value === null) element.removeAttribute(attribute);
        else element.setAttribute(attribute, value);
        undo.push(() => {
            if (previous === null) element.removeAttribute(attribute);
            else element.setAttribute(attribute, previous);
        });
    }

    function clearContent() {
        view?.clearTimeout(timer);
        timer = undefined;
        routePlaceId = undefined;
        placeKey = '';
        while (undo.length) undo.pop()?.();
        badges = [];
        refreshCampaigns();
    }

    function refreshCampaigns() {
        if (!campaignHost || (!badges.length && !campaignKey)) return;
        const activeRoute = getRouteActive();
        const zoom = getZoom();
        const now = Date.now() + clockOffset;
        const visible = activeRoute || signal.aborted ? [] : badges.filter(badge =>
            Date.parse(badge.startsAt) <= now && now < Date.parse(badge.endsAt)
            && (badge.minZoom == null || (zoom !== undefined && zoom >= badge.minZoom))
            && (badge.maxZoom == null || (zoom !== undefined && zoom <= badge.maxZoom)));
        const key = JSON.stringify(visible);
        if (campaignKey === key) return;
        campaignKey = key;
        renderCampaignDisplay(campaignHost, { badges: visible.map(badge => ({ ...badge, imageUrl: badge.imageUrl ?? undefined })),
            activeRoute, channel, zoom });
        campaignHost.hidden = campaignHost.childElementCount === 0;
    }

    /** @param {PlaceDetail} place @param {PortalBootstrap} release */
    function render(place, release) {
        if(place.canNavigate) routePlaceId = place.id;
        const title = text(place.name);
        if (title) {
            setText(find('area-title'), title);
            setAttribute(find('area-title'), 'lang', place.nameLocale);
        }
        const description = text(place.description);
        if (description) {
            const descriptionElement = find('area-description');
            setText(descriptionElement, [description, linkedFloorsText].filter(Boolean).join('\n\n'));
            setStyle(descriptionElement, 'color', '#555');
            setStyle(descriptionElement, 'fontStyle', 'normal');
            if (!linkedFloorsText) setAttribute(descriptionElement, 'lang', place.descriptionLocale);
        }

        const { state } = place.openingStatus;
        const status = state === 'unknown' ? null : openingLabels[state];
        const statusElement = find('meta-status');
        const hoursElement = find('meta-hours');
        const legacyHours = hoursRow?.style.display === 'flex' ? text(hoursElement?.textContent) : '';
        const hours = status ? '' : text(place.legacyHours) || legacyHours;
        const hasHours = Boolean(status || hours);
        setText(statusElement, status?.[0] ?? '');
        if (status) setStyle(statusElement, 'color', status[1]);
        setStyle(statusElement, 'display', status ? '' : 'none');
        setStyle(find('meta-hours-separator'), 'display', 'none');
        setText(hoursElement, hours);
        setStyle(hoursElement, 'display', hours ? '' : 'none');
        setStyle(hoursRow, 'display', hasHours ? 'flex' : 'none');

        const phone = text(place.phone);
        const telephone = phone.replace(/[\s().-]/g, '');
        const phoneElement = find('meta-phone');
        setText(phoneElement, phone);
        setAttribute(phoneElement, 'href', /^\+?[0-9*#]+$/.test(telephone) ? `tel:${telephone}` : null);
        setStyle(phoneRow, 'display', phone ? 'flex' : 'none');
        setStyle(metaPanel, 'display', hasHours || phone || locationRow?.style.display === 'flex' ? 'block' : 'none');

        const fallbackImage = text(legacyImage);
        const publishedFallback = text(place.legacyImage);
        if (galleryHost && (place.gallery.length > 0 || !fallbackImage && publishedFallback)) {
            const unmount = mountGallery(galleryHost, { items: place.gallery,
                legacyUrl: fallbackImage || publishedFallback, intervalMs: release.galleryIntervalMs, locale });
            undo.push(() => { unmount(); galleryHost.hidden = true; });
            if (galleryHost.childElementCount) {
                galleryHost.hidden = false;
                if (image) {
                    const display = image.style.display;
                    image.style.display = 'none';
                    undo.push(() => { image.style.display = image.complete && !image.naturalWidth ? 'none' : display; });
                }
            }
        }

    }

    /** @param {PlaceDetail} place @param {PortalBootstrap} release */
    function updateLiveContent(place, release) {
        const asOf = Date.parse(place.openingStatus.asOf);
        clockOffset = Number.isFinite(asOf) ? asOf - Date.now() : 0;
        badges = release.capabilities.campaigns && !critical && place.operational === false ? place.badges : [];
        refreshCampaigns();
        const now = Date.now() + clockOffset;
        const boundaries = [Date.parse(place.openingStatus.nextChangeAt ?? ''), ...badges.map(badge => Date.parse(badge.endsAt))];
        scheduleRefresh(Math.min(...boundaries.filter(boundary => boundary > now)) - now);
    }

    function scheduleRefresh(delay = 60000) {
        view?.clearTimeout(timer);
        if (!signal.aborted) timer = view?.setTimeout(() => {
            refreshCampaigns();
            void load();
        }, Math.min(60000, Math.max(50, delay)));
    }

    async function load() {
        try {
            const publicClient = client ??= createPortalV3Client({ site, channel, locale });
            const result = await publicClient.readPublished(async (_release, request) => {
                const link = await publicClient.resolvePlaceLink({ legacy: legacyId }, request);
                if (link.state === 'resolved' && link.candidates.length === 1) {
                    return publicClient.getPlace(link.candidates[0].id, request);
                }
            }, { signal });
            if (signal.aborted) return;
            bootstrap = result.bootstrap;
            if (result.data) {
                const place = result.data;
                const key = JSON.stringify([bootstrap.releaseId, bootstrap.galleryIntervalMs,
                    {...place, badges: undefined, openingStatus: {...place.openingStatus, asOf: undefined}}]);
                if (placeKey !== key) {
                    clearContent();
                    render(place, bootstrap);
                    placeKey = key;
                }
                updateLiveContent(place, bootstrap);
            } else {
                clearContent();
                scheduleRefresh();
            }
        } catch {
            if (!signal.aborted) { clearContent(); scheduleRefresh(); }
        }
    }

    if (!signal.aborted) {
        signal.addEventListener('abort', clearContent, { once: true });
        find('btn-route-end')?.addEventListener('click', () => {
            if(routePlaceId) recordInteraction({site,channel,releaseId:bootstrap?.releaseId,kind:'route-request',entityId:routePlaceId});
        }, {signal,capture:true});
        void load();
    }
    return refreshCampaigns;
}
