// @ts-check
import { currentMappedinId } from '../config/selectableFloors.js';
import { createPortalV3Client, isPortalChannel, isPortalPlaceId } from './publicClient.js';

/** @typedef {import('./publicClient.js').PublicPlace & {locationRef?: unknown}} SearchPlace */
/** @typedef {'web' | 'kiosk'} MapChannel */
/** @typedef {{id?: string, mappedinId?: string}} MapObject */
/** @typedef {import('./publicClient.js').BadgeSummary} BadgeSummary */
/** @template T @typedef {{name: string, primaryObject: T, floorId: string | null}} LegacyResult */
/** @template T @typedef {{name: string, object: T, floorId: string, floorLabel: string | null, badges: BadgeSummary[]}} MapResult */
/** @typedef {{id: string, name: string, floorLabel: string | null, badges: BadgeSummary[]}} CatalogResult */

/**
 * @param {{query: string, site?: string, channel: MapChannel, locale: string, signal?: AbortSignal,
 * fetchImpl?: typeof fetch, now?: () => number}} options
 * @returns {Promise<{items: SearchPlace[], expiresAt: number} | null>}
 */
export async function readPortalMapSearch({ query, site = 'default', channel, locale, signal, fetchImpl, now = Date.now }) {
    const q = query.trim();
    if (!q || q.length > 160 || signal?.aborted) return null;
    try {
        const client = createPortalV3Client({ site, channel, locale, fetchImpl });
        const { data } = await client.readPublished(async (release, request) => {
            if (release.capabilities.search) return client.search({ q, limit: 30 }, request);
        }, { signal });
        if (!data || signal?.aborted) return null;
        const expiresAt = Date.parse(data.expiresAt);
        const asOf = Date.parse(data.asOf);
        if (!(expiresAt > Math.max(asOf, now()))) return null;
        return { items: data.items, expiresAt };
    } catch {
        return null;
    }
}

/** @param {{placeId:string,site?:string,channel:unknown,locale:string,signal?:AbortSignal,fetchImpl?:typeof fetch}} options */
export async function readPortalMapDestination({ placeId, site = 'default', channel, locale, signal, fetchImpl }) {
    if (!isPortalPlaceId(placeId) || !isPortalChannel(channel) || signal?.aborted) return null;
    try {
        const client = createPortalV3Client({ site, channel, locale, fetchImpl });
        const { data } = await client.readPublished((release, request) => release.capabilities.places
            ? client.getPlace(placeId, request) : Promise.resolve(undefined), { signal });
        return data?.canNavigate && locationReference(data.locationRef) && !signal?.aborted ? data : null;
    } catch {
        return null;
    }
}

/** @param {unknown} value */
function locationReference(value) {
    if (!value || typeof value !== 'object' || !('mappedinId' in value) || !('floorId' in value)) return null;
    const { mappedinId, floorId } = value;
    if (typeof mappedinId !== 'string' || !mappedinId.trim() || mappedinId.length > 180 ||
        !(floorId === null || typeof floorId === 'string' && floorId.trim())) return null;
    const mappedinFloorId='mappedinFloorId' in value&&typeof value.mappedinFloorId==='string'?value.mappedinFloorId:null;
    return { mappedinId: currentMappedinId(mappedinId), mappedinFloorId: currentMappedinId(mappedinFloorId) };
}

/**
 * Match public rows to local geometry using exact identifiers. V2 still decides local eligibility.
 * @template {MapObject} T
 * @param {{items: SearchPlace[], objects: T[], legacy: LegacyResult<T>[], allowedFloorIds: ReadonlySet<string>,
 * getEligible: (object: T) => LegacyResult<T> | undefined, getFloorLabel: (result: LegacyResult<T>) => string | null,
 * isOperational: (object: T) => boolean}} options
 */
export function mergePortalMapSearch({ items, objects, legacy, allowedFloorIds, getEligible, getFloorLabel, isOperational }) {
    /** @type {Map<string, Set<T>>} */
    const lookup = new Map();
    for (const object of objects) {
        for (const key of [object.id, object.mappedinId]) {
            if (!key) continue;
            let matches = lookup.get(key);
            if (!matches) lookup.set(key, matches = new Set());
            matches.add(object);
        }
    }

    /** @type {MapResult<T>[]} */
    const mapResults = [];
    /** @type {CatalogResult[]} */
    const catalogResults = [];
    /** @type {Set<T | string>} */
    const seenObjects = new Set();
    const seenPlaces = new Set();
    let hasPortalResults = false;
    /** @param {LegacyResult<T>} result @param {string} [name] @param {string | null} [floorLabel] @param {BadgeSummary[]} [badges] */
    function appendMap(result, name = result.name, floorLabel = getFloorLabel(result),badges=[]) {
        const object = result.primaryObject;
        const key = object.id || object.mappedinId || object;
        if (seenObjects.has(key) || !result.floorId || !allowedFloorIds.has(result.floorId)) return;
        seenObjects.add(key);
        mapResults.push({ object, name, floorId: result.floorId, floorLabel,badges });
    }

    for (const result of legacy) {
        if (isOperational(result.primaryObject)) appendMap(result);
    }
    for (const place of items) {
        if (seenPlaces.has(place.id)) continue;
        seenPlaces.add(place.id);
        const ref = locationReference(place.locationRef);
        const mapFloorId = currentMappedinId(place.mapFloorId);
        if ((mapFloorId && !allowedFloorIds.has(mapFloorId)) ||
            (ref?.mappedinFloorId && !allowedFloorIds.has(ref.mappedinFloorId))) continue;

        const objectsForRef = ref?.mappedinId ? lookup.get(ref.mappedinId) : undefined;
        const matches = objectsForRef ? [...objectsForRef].map(getEligible).filter(Boolean) : [];
        if (objectsForRef?.size && !matches.length) continue;
        const match = matches[0];
        const expectedFloor = ref?.mappedinFloorId ?? mapFloorId;
        const agrees = !ref?.mappedinFloorId || !mapFloorId || ref.mappedinFloorId === mapFloorId;
        if (place.canNavigate && objectsForRef?.size === 1 && match && agrees &&
            (!expectedFloor || expectedFloor === match.floorId)) {
            const operational = isOperational(match.primaryObject);
            appendMap(match, operational ? match.name : place.name.trim() || match.name,
                operational ? getFloorLabel(match) : place.floorLabel || getFloorLabel(match),operational?[]:place.badges);
            hasPortalResults = true;
        } else {
            catalogResults.push({ id: place.id, name: place.name.trim() || 'Địa điểm chưa có tên', floorLabel: place.floorLabel,
                badges:place.operational?[]:place.badges });
            hasPortalResults = true;
        }
    }
    for (const result of legacy) appendMap(result);
    return { mapResults, catalogResults, hasPortalResults };
}

/**
 * @template T
 * @param {Document} doc
 * @param {{mapResults: MapResult<T>[], catalogResults: CatalogResult[]}} results
 * @param {{site: string, channel: MapChannel, onSelect: (result: MapResult<T>) => void, canActivate: () => boolean}} options
 */
export function renderPortalMapSearch(doc, { mapResults, catalogResults }, { site, channel, onSelect, canActivate }) {
    const root = doc.createElement('div');
    /** @param {HTMLElement} row @param {{name: string, floorLabel: string | null, badges?: BadgeSummary[]}} label */
    function fillRow(row, { name, floorLabel,badges=[] }) {
        Object.assign(row.style, { display: 'block', width: '100%', padding: '10px 16px', border: '0',
            borderBottom: '1px solid #f0f2f5', background: 'white', color: '#15306b', textAlign: 'start',
            cursor: 'pointer', textDecoration: 'none', overflowWrap: 'anywhere' });
        const title = doc.createElement('span');
        title.textContent = name;
        row.append(title);
        if (floorLabel) {
            const floor = doc.createElement('small');
            floor.textContent = floorLabel;
            Object.assign(floor.style, { display: 'block', color: '#475569' });
            row.append(floor);
        }
        for(const badge of badges.slice(0,2)) {
            const tag=doc.createElement('small');
            tag.textContent=badge.sponsored?`${badge.name} · Được tài trợ`:badge.name;
            Object.assign(tag.style,{display:'block',color:'#82501d'});
            row.append(tag);
        }
    }

    for (const result of mapResults) {
        const button = doc.createElement('button');
        button.type = 'button';
        fillRow(button, result);
        button.addEventListener('click', () => { if (canActivate()) onSelect(result); });
        root.append(button);
    }
    if (catalogResults.length) {
        const catalog = doc.createElement('section');
        const heading = doc.createElement('h3');
        heading.textContent = 'Kết quả danh mục';
        Object.assign(heading.style, { margin: '0', padding: '8px 16px', fontSize: '12px', color: '#475569' });
        catalog.append(heading);
        for (const result of catalogResults) {
            const link = doc.createElement('a');
            link.href = `/viewer-v3?${new URLSearchParams({ place: result.id, site, channel })}`;
            fillRow(link, result);
            link.addEventListener('click', event => { if (!canActivate()) event.preventDefault(); });
            catalog.append(link);
        }
        root.append(catalog);
    }
    return root;
}
