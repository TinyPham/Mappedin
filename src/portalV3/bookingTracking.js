// @ts-check

import { isPortalPlaceId, PortalV3ClientError } from './publicClient.js';

/** @typedef {import('./publicClient.js').BookingIntent} BookingIntent */
/** @typedef {import('./publicClient.js').BookingResult} BookingResult */
/** @typedef {{serviceId:string, actionKey:string}} BookingAction */
/** @typedef {{session:string, idempotencyKey:string, intentId?:string}} SavedBooking */

/** Isolates visitor intent credentials by site, channel, service, and action. */
export function createBookingTracker(/** @type {{client: ReturnType<typeof import('./publicClient.js').createPortalV3Client>, site: string,
    channel: import('./publicClient.js').PortalChannel, storage?: Storage, cryptoImpl?: Crypto}} */
    { client, site, channel, storage, cryptoImpl = globalThis.crypto }) {
    /** @type {Map<string, ReturnType<typeof track>>} */
    const actions = new Map();
    const tabStorage = channel === 'kiosk' ? undefined : storage;

    /** @param {BookingAction} action @param {string} storageKey */
    function track(action, storageKey) {
        /** @type {SavedBooking | undefined} */
        let saved;
        /** @type {BookingIntent | undefined} */
        let lastIntent;
        /** @type {Promise<BookingResult> | undefined} */
        let inFlight;
        try {
            const data = JSON.parse(tabStorage?.getItem(storageKey) ?? 'null');
            if (typeof data?.session === 'string' && /^[a-f0-9]{64}$/.test(data.session) && isPortalPlaceId(data.idempotencyKey)
                && (data.intentId === undefined || isPortalPlaceId(data.intentId))) saved = data;
        } catch { /* In-memory tracking remains available. */ }

        /** @param {SavedBooking} [value] */
        function save(value) {
            saved = value;
            try {
                if (value) tabStorage?.setItem(storageKey, JSON.stringify(value));
                else tabStorage?.removeItem(storageKey);
            } catch { /* In-memory tracking remains available. */ }
        }

        /** @param {() => Promise<BookingResult>} operation */
        function run(operation) {
            inFlight ??= operation().finally(() => { inFlight = undefined; });
            return inFlight;
        }

        /** @param {BookingIntent} intent */
        function checkAction(intent) {
            if (intent.serviceId !== action.serviceId || intent.actionKey !== action.actionKey || (saved?.intentId && saved.intentId !== intent.id)) {
                throw new PortalV3ClientError('INVALID_RESPONSE', 'Yêu cầu trả về không khớp với dịch vụ.');
            }
            lastIntent = intent;
        }

        /** @param {boolean} cancel */
        function read(cancel) {
            return run(async () => {
                if (!saved?.intentId) throw new PortalV3ClientError('INVALID_INPUT', 'Chưa có yêu cầu để tra cứu.');
                const { intentId, session } = saved;
                try {
                    const intent = await (cancel ? client.cancelBooking(intentId, session) : client.readBooking(intentId, session));
                    checkAction(intent);
                    return { intent, url: null };
                } catch (error) {
                    if (error instanceof PortalV3ClientError && error.status === 404) {
                        lastIntent = undefined;
                        save();
                    }
                    throw error;
                }
            });
        }

        return {
            hasIntent: () => Boolean(saved?.intentId),
            /** @param {string} releaseId */
            start: releaseId => run(async () => {
                if (!saved || (lastIntent && lastIntent.status !== 'pending')) {
                    save({ session: Array.from(cryptoImpl.getRandomValues(new Uint8Array(32)),
                        byte => byte.toString(16).padStart(2, '0')).join(''), idempotencyKey: cryptoImpl.randomUUID() });
                    lastIntent = undefined;
                }
                // Save the original key before issuing the request so a lost response remains retryable.
                const current = /** @type {SavedBooking} */ (saved);
                const result = await client.startBooking({ ...action, releaseId, idempotencyKey: current.idempotencyKey }, current.session);
                checkAction(result.intent);
                if (!current.intentId) save({ ...current, intentId: result.intent.id });
                return result;
            }),
            refresh: () => read(false),
            cancel: () => read(true),
        };
    }

    return {
        /** @param {BookingAction} action */
        forAction(action) {
            const storageKey = `portal-v3:booking:${JSON.stringify([site, channel, action.serviceId, action.actionKey])}`;
            const current = actions.get(storageKey) ?? track(action, storageKey);
            actions.set(storageKey, current);
            return current;
        },
    };
}
