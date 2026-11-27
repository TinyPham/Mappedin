// @ts-check

/** @typedef {'web' | 'kiosk' | 'mobile'} PortalChannel */
/** @typedef {{ releaseId?: string | null, signal?: AbortSignal }} PortalRequest */
/** @typedef {{ key: string, label: string }} PlaceType */
/** @typedef {{ apiVersion: 1, siteId: string, channel: PortalChannel, releaseId: string | null, revision: number, languages: string[], placeTypes: PlaceType[], galleryIntervalMs: number, capabilities: { places: boolean, search: boolean, campaigns: boolean, services: boolean } }} PortalBootstrap */
/** @typedef {{ state: 'open' | 'closed' | 'closing-soon' | 'unknown', nextChangeAt: string | null, asOf: string }} OpeningStatus */
/** @typedef {{ id: string, name: string, kind: 'featured' | 'sale' | 'new' | 'event', sponsored: boolean }} BadgeSummary */
/** @typedef {BadgeSummary & { priority: number, ctaUrl?: string, imageUrl?: string | null, minZoom?: number, maxZoom?: number, startsAt: string, endsAt: string, description: string }} Campaign */
/** @typedef {{ id: string, name: string, nameLocale: string | null, type: string, brand: string | null, floorId: string | null, mapFloorId?:string|null, floorLabel: string | null, categoryId: number | null, subCategoryId: number | null, canNavigate: boolean, locationRef?: {mappedinId:string,floorId:string|null,mappedinFloorId?:string|null}|null, operational?:boolean, openingStatus: OpeningStatus, badges: BadgeSummary[] }} PublicPlace */
/** @typedef {{ url: string, assetId: string, revision: number, alt?: Record<string, string>, caption?: Record<string, string>, cover?: boolean }} GalleryItem */
/** @typedef {{ key: string, label: string, kind: 'text'|'number'|'boolean'|'link', value: string|number|boolean }} PublicFeature */
/** @typedef {Omit<PublicPlace, 'badges'> & { description: string, descriptionLocale: string | null, phone: string | null, website: string | null, gallery: GalleryItem[], legacyImage: string | null, legacyHours: string | null, badges: Campaign[], extras: PublicFeature[], locationRef: { mappedinId: string, floorId: string | null } | null, operational: boolean }} PlaceDetail */
/** @typedef {{ q?: string, floorId?: string, type?: string, brand?: string, openNow?: boolean, offer?: boolean, limit?: number, cursor?: string }} PlaceFilters */
/** @typedef {{ releaseId: string, items: PublicPlace[], total: number, asOf: string, expiresAt: string, nextCursor: string | null }} PlacePage */
/** @typedef {{ id: string, name: string, floorLabel: string | null, canNavigate: boolean }} PlaceLinkCandidate */
/** @typedef {{ releaseId: string, state: 'resolved'|'retired'|'ambiguous'|'missing', candidates: PlaceLinkCandidate[] }} PlaceLink */
/** @typedef {{ releaseId: string, asOf: string, items: (Campaign & { placeIds: string[] })[] }} CampaignList */

const channels = /** @type {const} */ (['web', 'kiosk', 'mobile']);
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

/** @typedef {{key:string,label:string,kind?:string,parentKey?:string,capacity?:number,parkingFeatures?:{evCharging?:boolean,accessible?:boolean}}} PublicResource */
/** @typedef {{amenities:string[],lobby:{id:string,name:string,canNavigate:boolean}|null}} PublicHotel */
/** @typedef {{id:string,type:string,name:string,description:string,placeIds:string[],resources:PublicResource[],actions:{key:string,kind:string,label:string,url:string}[],hotel?:PublicHotel,availability:{status:string,asOf:string|null}}} PublicService */
/** @typedef {{total:number,available:number,occupied:number,reserved?:number,unavailable?:number,unknown?:number}} ParkingCounts */
/** @typedef {{status:'unknown'}|{status:'fresh'|'partial',data:ParkingCounts,resourceKeys:string[]}} ParkingTotal */
/** @typedef {{checkIn:string,checkOut:string,availableRooms:number,rateMinor?:number,currency?:string,rateBasis?:'night'|'stay',taxes?:'included'|'excluded',rateExpiresAt?:string,cancellation?:{policy:'non-refundable'}|{policy:'free-until',deadline:string}}} HotelStay */
/** @typedef {{checkIn?:string,checkOut?:string}} AvailabilityDates */
/** @typedef {{serviceId:string,resourceKey:string,observedAt:string} & (
 * {status:'stale',kind:'parking'|'hotel'} | {status:'fresh',kind:'parking',data:ParkingCounts} | {status:'fresh',kind:'hotel',data:HotelStay,rateStatus?:'stale'}
 * ) | {status:'unknown'}} AvailabilityReading */
/** @typedef {{serviceId:string,asOf:string,readings:AvailabilityReading[],total:ParkingTotal|null,groups?:(ParkingTotal & {resourceKey:string})[]}} ServiceAvailability */
/** @typedef {'pending'|'confirmed'|'failed'|'cancelled'|'expired'} BookingStatus */
/** @typedef {{id:string, serviceId:string, actionKey:string, status:BookingStatus, expiresAt:string, handoffAt:string|null}} BookingIntent */
/** @typedef {{intent:BookingIntent, url:string|null}} BookingResult */
export class PortalV3ClientError extends Error {
    /** @param {string} code @param {string} message @param {number} [status] */
    constructor(code, message, status = 0) {
        super(message);
        this.name = 'PortalV3ClientError';
        this.code = code;
        this.status = status;
    }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function record(value) {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** @param {unknown} value @returns {value is string} */
export function isPortalPlaceId(value) {
    return typeof value === 'string' && uuid.test(value);
}

/** @param {unknown} value @returns {value is PortalChannel} */
export function isPortalChannel(value) {
    return channels.some(channel => channel === value);
}

/** @param {unknown} value */
const nullableText = value => value === null || typeof value === 'string';

/** @param {unknown} value */
const finite = value => typeof value === 'number' && Number.isFinite(value);

/** @param {unknown} value */
function badge(value) {
    return record(value) && isPortalPlaceId(value.id) && typeof value.name === 'string'
        && typeof value.sponsored === 'boolean' && ['featured', 'sale', 'new', 'event'].some(kind => kind === value.kind);
}

/** @param {unknown} value */
function campaign(value) {
    return record(value) && badge(value) && finite(value.priority) && typeof value.description === 'string'
        && typeof value.startsAt === 'string' && typeof value.endsAt === 'string'
        && (value.minZoom === undefined || finite(value.minZoom)) && (value.maxZoom === undefined || finite(value.maxZoom))
        && (value.imageUrl === undefined || nullableText(value.imageUrl))
        && (value.ctaUrl === undefined || typeof value.ctaUrl === 'string');
}

/** @param {unknown} value */
function openingStatus(value) {
    return record(value) && ['open', 'closed', 'closing-soon', 'unknown'].some(state => state === value.state)
        && nullableText(value.nextChangeAt) && typeof value.asOf === 'string';
}

/** @param {unknown} value */
function placeSummary(value) {
    return record(value) && isPortalPlaceId(value.id) && typeof value.name === 'string' && nullableText(value.nameLocale)
        && typeof value.type === 'string' && nullableText(value.brand) && nullableText(value.floorId) && nullableText(value.floorLabel)
        && typeof value.canNavigate === 'boolean' && openingStatus(value.openingStatus)
        && Array.isArray(value.badges) && value.badges.every(badge);
}

/** @param {unknown} value */
function feature(value) {
    if (!record(value) || typeof value.key !== 'string' || typeof value.label !== 'string') return false;
    if (value.kind === 'boolean') return typeof value.value === 'boolean';
    if (value.kind === 'number') return finite(value.value);
    return (value.kind === 'text' || value.kind === 'link') && typeof value.value === 'string';
}

/** @param {string} message */
function invalidInput(message) {
    return new PortalV3ClientError('INVALID_INPUT', message);
}

function invalidResponse() {
    return new PortalV3ClientError('INVALID_RESPONSE', 'Dữ liệu trả về không hợp lệ.');
}

function releaseChanged() {
    return new PortalV3ClientError('RELEASE_CHANGED', 'Bản phát hành đã đổi. Vui lòng tải lại.', 409);
}

/** @param {unknown} value @returns {value is string} */
const dateTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

/** @param {unknown} value */
const count = value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** @param {unknown} value */
function parkingCounts(value) {
    return record(value) && [value.total, value.available, value.occupied].every(count)
        && [value.reserved, value.unavailable, value.unknown].every(item => item === undefined || count(item));
}

/** @param {unknown} value @param {unknown[]} placeIds */
function publicHotel(value, placeIds) {
    if (!record(value) || !Array.isArray(value.amenities) || value.amenities.length > 24 ||
        !value.amenities.every(label => typeof label === 'string' && label.trim().length > 0 && label.length <= 96)) return false;
    const lobby = value.lobby;
    return lobby === null || (record(lobby) && isPortalPlaceId(lobby.id) && placeIds.includes(lobby.id) &&
        typeof lobby.name === 'string' && typeof lobby.canNavigate === 'boolean');
}

/** @param {unknown} value */
function parkingTotal(value) {
    return record(value) && (value.status === 'unknown' || ((value.status === 'fresh' || value.status === 'partial')
        && parkingCounts(value.data) && Array.isArray(value.resourceKeys) && value.resourceKeys.every(key => typeof key === 'string')));
}

/** @param {unknown} value @param {string} serviceId */
function availabilityReading(value, serviceId) {
    if (!record(value)) return false;
    if (value.status === 'unknown') return true;
    if (value.serviceId !== serviceId || typeof value.resourceKey !== 'string' || !dateTime(value.observedAt)
        || (value.kind !== 'parking' && value.kind !== 'hotel')) return false;
    if (value.status === 'stale') return true;
    if (value.status !== 'fresh') return false;
    if (value.kind === 'parking') return parkingCounts(value.data);
    if (!record(value.data)) return false;
    const { checkIn, checkOut, availableRooms, rateMinor, currency, rateExpiresAt, cancellation } = value.data;
    return typeof checkIn === 'string' && typeof checkOut === 'string' && count(availableRooms)
        && ((rateMinor === undefined && currency === undefined) || (count(rateMinor) && typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)))
        && (rateExpiresAt === undefined || dateTime(rateExpiresAt)) && (cancellation === undefined || (record(cancellation)
            && (cancellation.policy === 'non-refundable' || (cancellation.policy === 'free-until' && dateTime(cancellation.deadline)))));
}

/** @param {unknown} value @returns {value is BookingIntent} */
function bookingIntent(value) {
    return record(value) && isPortalPlaceId(value.id) && isPortalPlaceId(value.serviceId)
        && typeof value.actionKey === 'string' && typeof value.status === 'string'
        && ['pending', 'confirmed', 'failed', 'cancelled', 'expired'].includes(value.status)
        && dateTime(value.expiresAt) && (value.handoffAt === null || dateTime(value.handoffAt));
}

/** @param {unknown} value @returns {value is string} */
function bookingUrl(value) {
    if (typeof value !== 'string' || !/^https:\/\/[^/?#@]+(?=[/?#]|$)/i.test(value) || /[\s\\\u0000-\u001f\u007f]/u.test(value)) return false;
    try { return Boolean(new URL(value).hostname); } catch { return false; }
}

/**
 * Public, anonymous, same-origin transport. Reads may be pinned to a bootstrap release.
 * @param {{ site?: string, channel?: PortalChannel, locale?: string, fetchImpl?: typeof fetch }} [config]
 */
export function createPortalV3Client({ site = 'default', channel = 'web', locale = 'vi', fetchImpl = globalThis.fetch } = {}) {
    if (typeof site !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(site) || !isPortalChannel(channel)) {
        throw invalidInput('Mã trang hoặc kênh hiển thị không hợp lệ.');
    }
    if (typeof locale !== 'string' || !/^[a-z]{2,3}(?:-[a-z]{2})?$/i.test(locale)) throw invalidInput('Mã ngôn ngữ không hợp lệ.');
    const base = `/api/v1/sites/${encodeURIComponent(site)}/channels/${channel}`;

    /** @param {string} path @param {RequestInit} options */
    async function request(path, options) {
        const response = await fetchImpl(`${base}/${path}`, { ...options, credentials: 'omit', cache: 'no-store' });
        /** @type {unknown} */
        const body = await response.json().catch(() => null);
        options.signal?.throwIfAborted();
        if (!response.ok) {
            const code = record(body) && typeof body.code === 'string' ? body.code : 'REQUEST_FAILED';
            const message = record(body) && typeof body.error === 'string' ? body.error : 'Không tải được dữ liệu.';
            throw new PortalV3ClientError(code, message, response.status);
        }
        if (!record(body)) throw invalidResponse();
        return body;
    }

    /** @param {string} path @param {PortalRequest} [options] @param {URLSearchParams} [params] */
    async function get(path, { releaseId, signal } = {}, params) {
        const headers = new Headers({ Accept: 'application/json' });
        if (releaseId != null) {
            if (!isPortalPlaceId(releaseId)) throw invalidInput('Mã bản phát hành không hợp lệ.');
            headers.set('X-Portal-Release', releaseId);
        }
        const query = params?.size ? `?${params}` : '';
        const body = await request(`${path}${query}`, { method: 'GET', headers, signal });
        if (releaseId && body.releaseId !== releaseId) throw releaseChanged();
        return body;
    }

    /** @param {string} path @param {string} session @param {object} [payload] */
    async function requestBooking(path, session, payload) {
        if (!/^[a-f0-9]{64}$/.test(session)) throw invalidInput('Phiên đặt chỗ không hợp lệ.');
        const headers = new Headers({ Accept: 'application/json', 'X-Booking-Session': session });
        if (payload) headers.set('Content-Type', 'application/json');
        return request(path, { method: payload ? 'POST' : 'GET', headers, body: payload && JSON.stringify(payload), redirect: 'error' });
    }

    /** @param {{serviceId:string,actionKey:string,releaseId:string,idempotencyKey:string}} payload @param {string} session @returns {Promise<BookingResult>} */
    async function startBooking(payload, session) {
        const { serviceId, actionKey, releaseId, idempotencyKey } = payload;
        if (![serviceId, releaseId, idempotencyKey].every(isPortalPlaceId) || typeof actionKey !== 'string' || !actionKey || actionKey.length > 160) {
            throw invalidInput('Yêu cầu đặt chỗ không hợp lệ.');
        }
        const { intent, url } = await requestBooking('bookings', session, { serviceId, actionKey, releaseId, idempotencyKey });
        if (!bookingIntent(intent) || intent.serviceId !== serviceId || intent.actionKey !== actionKey
            || (intent.status === 'pending' ? !bookingUrl(url) : url !== null)) throw invalidResponse();
        return { intent, url: /** @type {string|null} */ (url) };
    }

    /** @param {string} id @param {string} session @param {boolean} cancel @returns {Promise<BookingIntent>} */
    async function bookingStatus(id, session, cancel) {
        if (!isPortalPlaceId(id)) throw invalidInput('Mã yêu cầu đặt chỗ không hợp lệ.');
        const { intent } = await requestBooking(`bookings/${id}${cancel ? '/cancel' : ''}`, session, cancel ? {} : undefined);
        if (!bookingIntent(intent) || intent.id !== id) throw invalidResponse();
        return intent;
    }

    /** @param {{signal?: AbortSignal}} [options] @returns {Promise<PortalBootstrap>} */
    async function bootstrap({ signal } = {}) {
        const body = await get('bootstrap', { signal });
        if (body.apiVersion !== 1 || body.siteId !== site || body.channel !== channel
            || !(body.releaseId === null || isPortalPlaceId(body.releaseId)) || !finite(body.revision)
            || !Array.isArray(body.languages) || !body.languages.every(language => typeof language === 'string')
            || !Array.isArray(body.placeTypes) || !body.placeTypes.every(type => record(type) && typeof type.key === 'string' && typeof type.label === 'string')
            || !finite(body.galleryIntervalMs) || !record(body.capabilities)) throw invalidResponse();
        const { places, search, campaigns, services } = body.capabilities;
        if (typeof places !== 'boolean' || typeof search !== 'boolean' || typeof campaigns !== 'boolean'
            || typeof services !== 'boolean') throw invalidResponse();
        return /** @type {PortalBootstrap} */ (/** @type {unknown} */ (body));
    }

    /** @param {'places'|'search'} path @param {PlaceFilters} filters @param {PortalRequest} [options] @returns {Promise<PlacePage>} */
    async function lookup(path, filters, options) {
        const params = new URLSearchParams({ locale });
        const { q, floorId, type, brand, openNow, offer, limit, cursor } = filters;
        for (const [key, value] of Object.entries({ q: q?.trim(), floorId, type, brand, openNow, offer, limit, cursor })) {
            if (value !== undefined && value !== '') params.set(key, String(value));
        }
        const body = await get(path, options, params);
        if (!isPortalPlaceId(body.releaseId) || !Number.isSafeInteger(body.total) || !nullableText(body.nextCursor)
            || typeof body.asOf !== 'string' || typeof body.expiresAt !== 'string'
            || !Array.isArray(body.items) || !body.items.every(placeSummary)) throw invalidResponse();
        return /** @type {PlacePage} */ (/** @type {unknown} */ (body));
    }

    /** @param {string} id @param {PortalRequest} [options] @returns {Promise<PlaceDetail>} */
    async function getPlace(id, options) {
        if (!isPortalPlaceId(id)) throw invalidInput('Mã địa điểm không hợp lệ.');
        const key = id.toLowerCase();
        const { releaseId, place } = await get(`places/${key}`, options, new URLSearchParams({ locale }));
        if (!isPortalPlaceId(releaseId) || !record(place) || place.id !== key || !placeSummary(place)
            || typeof place.description !== 'string' || !nullableText(place.descriptionLocale) || !nullableText(place.website)
            || !nullableText(place.phone) || !nullableText(place.legacyHours) || !nullableText(place.legacyImage)
            || !Array.isArray(place.extras) || !place.extras.every(feature) || !Array.isArray(place.badges) || !place.badges.every(campaign)
            || !Array.isArray(place.gallery) || !place.gallery.every(item => record(item) && typeof item.url === 'string')) throw invalidResponse();
        return /** @type {PlaceDetail} */ (/** @type {unknown} */ (place));
    }

    /** @param {{place?: string, legacy?: string}} target @param {PortalRequest} [options] @returns {Promise<PlaceLink>} */
    async function resolvePlaceLink({ place, legacy }, options) {
        const params = new URLSearchParams({ locale });
        if (place !== undefined && legacy === undefined && isPortalPlaceId(place)) params.set('place', place.toLowerCase());
        else if (place === undefined && legacy?.trim() && legacy.length <= 180) params.set('legacy', legacy);
        else throw invalidInput('Liên kết địa điểm không hợp lệ.');
        const body = await get('place-links/resolve', options, params);
        if (!isPortalPlaceId(body.releaseId) || !['resolved', 'retired', 'ambiguous', 'missing'].some(state => state === body.state)
            || !Array.isArray(body.candidates) || !body.candidates.every(row => record(row) && isPortalPlaceId(row.id)
                && typeof row.name === 'string' && nullableText(row.floorLabel) && typeof row.canNavigate === 'boolean')) throw invalidResponse();
        return /** @type {PlaceLink} */ (/** @type {unknown} */ (body));
    }

    /** @param {PortalRequest} [options] @returns {Promise<CampaignList>} */
    async function listCampaigns(options) {
        const body = await get('campaigns', options, new URLSearchParams({ locale }));
        if (!isPortalPlaceId(body.releaseId) || typeof body.asOf !== 'string' || !Array.isArray(body.items)
            || !body.items.every(item => record(item) && campaign(item) && Array.isArray(item.placeIds)
                && item.placeIds.every(isPortalPlaceId))) throw invalidResponse();
        return /** @type {CampaignList} */ (/** @type {unknown} */ (body));
    }

    /** @param {PortalRequest} [options] @returns {Promise<PublicService[]>} */
    async function listServices(options) {
        const body = await get('services', options, new URLSearchParams({ locale }));
        if (!isPortalPlaceId(body.releaseId) || !Array.isArray(body.items) || !body.items.every(item => record(item)
            && isPortalPlaceId(item.id) && typeof item.name === 'string' && typeof item.type === 'string'
            && typeof item.description === 'string' && Array.isArray(item.placeIds) && item.placeIds.every(isPortalPlaceId)
            && (item.hotel === undefined || item.type === 'hotel' && publicHotel(item.hotel, item.placeIds))
            && record(item.availability) && typeof item.availability.status === 'string'
            && Array.isArray(item.actions) && item.actions.every(action => record(action) && typeof action.key === 'string'
                && typeof action.kind === 'string' && typeof action.label === 'string' && typeof action.url === 'string')
            && Array.isArray(item.resources) && item.resources.every(resource => record(resource) && typeof resource.key === 'string' && typeof resource.label === 'string'
                && (resource.capacity === undefined || finite(resource.capacity))))) throw invalidResponse();
        return /** @type {PublicService[]} */ (/** @type {unknown} */ (body.items));
    }

    /** @param {string} id @param {AvailabilityDates} [dates] @param {PortalRequest} [options] @returns {Promise<ServiceAvailability>} */
    async function readAvailability(id,{checkIn,checkOut}={},options) {
        if(!isPortalPlaceId(id)) throw invalidInput('Mã dịch vụ không hợp lệ.');
        const params=new URLSearchParams();
        if(checkIn!==undefined) params.set('checkIn',checkIn);
        if(checkOut!==undefined) params.set('checkOut',checkOut);
        const body=await get(`services/${id}/availability`,options,params);
        if (body.serviceId !== id || !dateTime(body.asOf) || !Array.isArray(body.readings)
            || !body.readings.every(reading => availabilityReading(reading, id))
            || !(body.total === null || parkingTotal(body.total))
            || (body.groups !== undefined && (!Array.isArray(body.groups)
                || !body.groups.every(group => record(group) && typeof group.resourceKey === 'string' && parkingTotal(group))))) throw invalidResponse();
        return /** @type {ServiceAvailability} */ (/** @type {unknown} */ (body));
    }

    /**
     * Runs a set of reads under one release and repeats it once if the release changes.
     * @template T
     * @param {(bootstrap: PortalBootstrap, options: PortalRequest) => Promise<T>} read
     * @param {{bootstrap?: PortalBootstrap, signal?: AbortSignal}} [options]
     * @returns {Promise<{bootstrap: PortalBootstrap, data: T | undefined}>}
     */
    async function readPublished(read, { bootstrap: previous, signal } = {}) {
        let current = previous ?? await bootstrap({ signal });
        if (current.siteId !== site || current.channel !== channel) throw invalidInput('Bản phát hành không thuộc kênh này.');
        const readCurrent = () => current.releaseId && current.capabilities.places
            ? read(current, { releaseId: current.releaseId, signal }) : undefined;
        signal?.throwIfAborted();
        try {
            return { bootstrap: current, data: await readCurrent() };
        } catch (error) {
            if (!(error instanceof PortalV3ClientError) || error.code !== 'RELEASE_CHANGED') throw error;
        }
        signal?.throwIfAborted();
        current = await bootstrap({ signal });
        return { bootstrap: current, data: await readCurrent() };
    }

    return {
        bootstrap,
        /** @param {PlaceFilters} [filters] @param {PortalRequest} [options] */
        listPlaces: (filters = {}, options) => lookup('places', filters, options),
        /** @param {PlaceFilters} [filters] @param {PortalRequest} [options] */
        search: (filters = {}, options) => lookup('search', filters, options),
        getPlace, resolvePlaceLink, listCampaigns, listServices, readAvailability, readPublished,
        startBooking,
        /** @param {string} id @param {string} session */
        readBooking: (id, session) => bookingStatus(id, session, false),
        /** @param {string} id @param {string} session */
        cancelBooking: (id, session) => bookingStatus(id, session, true),
    };
}
