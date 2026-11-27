// @ts-check

/** @typedef {import('./publicClient.js').AvailabilityDates} AvailabilityDates */
/** @typedef {import('./publicClient.js').ServiceAvailability} ServiceAvailability */
/** @typedef {{dates:AvailabilityDates, result?:ServiceAvailability, loading:boolean, error?:string}} AvailabilityState */

const polling = {
    parking: { interval: 30_000, ttl: 120_000 },
    hotel: { interval: 60_000, ttl: 900_000 },
};
const MAX_BACKOFF = 300_000;
const REQUEST_TIMEOUT = 10_000;

/** @param {ServiceAvailability} result @param {number} now @param {number} ttl */
function expireReadings(result, now, ttl) {
    let next = Infinity;
    /** @param {number} deadline */
    function expires(deadline) {
        if (deadline <= now) return true;
        next = Math.min(next, deadline - now);
        return false;
    }
    const fresh = new Set();
    /** @type {ServiceAvailability['readings']} */
    const readings = result.readings.map(reading => {
        if (reading.status !== 'fresh') return reading;
        const { kind, serviceId, resourceKey, observedAt } = reading;
        if (expires(Date.parse(observedAt) + ttl + 1)) return { status: 'stale', kind, serviceId, resourceKey, observedAt };
        fresh.add(resourceKey);
        if (reading.kind === 'hotel' && reading.data.rateExpiresAt && expires(Date.parse(reading.data.rateExpiresAt))) {
            const { checkIn, checkOut, availableRooms } = reading.data;
            return { ...reading, rateStatus: 'stale', data: { checkIn, checkOut, availableRooms } };
        }
        return reading;
    });
    /** @param {import('./publicClient.js').ParkingTotal} group */
    const usable = group => group.status === 'unknown' || (group.resourceKeys.length > 0 && group.resourceKeys.every(key => fresh.has(key)));
    const total = result.total && !usable(result.total) ? { status: /** @type {const} */ ('unknown') } : result.total;
    const groups = result.groups?.map(group => usable(group) ? group : { resourceKey: group.resourceKey, status: /** @type {const} */ ('unknown') });
    return { result: { ...result, readings, total, groups }, next };
}

/** @param {HTMLElement} card @param {{kind:'parking'|'hotel', inspect:(dates:AvailabilityDates,signal:AbortSignal)=>Promise<ServiceAvailability>,
 * onState:(state:AvailabilityState)=>void}} options */
export function observeServiceAvailability(card, { kind, inspect, onState }) {
    const { interval, ttl } = polling[kind];
    const doc = card.ownerDocument;
    const view = /** @type {Window & typeof globalThis} */ (doc.defaultView);
    /** @type {AvailabilityDates | undefined} */
    let dates = kind === 'parking' ? {} : undefined;
    /** @type {{ result:ServiceAvailability, receivedAt:number } | undefined} */
    let last;
    /** @type {{ controller:AbortController, timeout:number } | undefined} */
    let inFlight;
    /** @type {number | undefined} */
    let pollTimer;
    /** @type {number | undefined} */
    let expiryTimer;
    /** @type {string | undefined} */
    let error;
    let failures = 0;
    let disposed = false;
    let intersecting = !view.IntersectionObserver;
    const visible = () => !disposed && card.isConnected && doc.visibilityState !== 'hidden';
    const shouldPoll = () => {
        if (!visible() || !intersecting || !dates) return false;
        if (!view.IntersectionObserver) return true;
        // A timer can run after scrolling but before IntersectionObserver delivers its next entry.
        const rect = card.getBoundingClientRect();
        return rect.bottom > 0 && rect.right > 0 && rect.top < view.innerHeight && rect.left < view.innerWidth;
    };

    function poll() {
        pollTimer = undefined;
        if (shouldPoll()) void load();
    }

    function paint() {
        view.clearTimeout(expiryTimer);
        if (disposed || !card.isConnected) return;
        if (!last) {
            onState({ dates: dates ?? {}, loading: Boolean(inFlight), error });
            return;
        }
        // Use the published server clock with locally elapsed time to avoid depending on the visitor's wall clock.
        const now = Date.parse(last.result.asOf) + (view.performance.now() - last.receivedAt);
        const fresh = expireReadings(last.result, now, ttl);
        onState({ dates: dates ?? {}, result: fresh.result, loading: Boolean(inFlight), error });
        if (Number.isFinite(fresh.next)) expiryTimer = view.setTimeout(paint, Math.ceil(fresh.next));
    }

    function stop() {
        view.clearTimeout(pollTimer);
        pollTimer = undefined;
        const request = inFlight;
        inFlight = undefined;
        view.clearTimeout(request?.timeout);
        request?.controller.abort();
    }

    async function load() {
        if (!visible() || !dates || inFlight) return;
        view.clearTimeout(pollTimer);
        pollTimer = undefined;
        const controller = new AbortController();
        const ticket = { controller, timeout: view.setTimeout(() => controller.abort(new Error('Tra cứu quá thời gian. Vui lòng thử lại.')), REQUEST_TIMEOUT) };
        inFlight = ticket;
        error = undefined;
        paint();
        try {
            const result = await inspect(dates, controller.signal);
            if (inFlight !== ticket) return;
            last = { result, receivedAt: view.performance.now() };
            failures = 0;
        } catch (cause) {
            if (inFlight !== ticket) return;
            error = cause instanceof Error ? cause.message : 'Không thể tra cứu. Vui lòng thử lại.';
            failures = Math.min(failures + 1, 4);
        } finally {
            if (inFlight === ticket) {
                inFlight = undefined;
                view.clearTimeout(ticket.timeout);
                paint();
                if (shouldPoll()) pollTimer = view.setTimeout(poll, Math.min(interval * 2 ** failures, MAX_BACKOFF));
            }
        }
    }

    function visibilityChanged() {
        if (!shouldPoll()) {
            stop();
            paint();
        } else if (!inFlight && pollTimer === undefined) {
            void load();
        }
    }

    const observer = view.IntersectionObserver ? new view.IntersectionObserver(entries => {
        intersecting = entries[entries.length - 1].isIntersecting;
        visibilityChanged();
    }) : undefined;
    observer?.observe(card);
    doc.addEventListener('visibilitychange', visibilityChanged);
    if (!observer && kind === 'parking') pollTimer = view.setTimeout(() => void load(), 0);

    return {
        /** @param {AvailabilityDates} selected */
        query(selected) {
            dates = selected;
            void load();
        },
        clear() {
            stop();
            dates = last = error = undefined;
            failures = 0;
            paint();
        },
        dispose() {
            disposed = true;
            observer?.disconnect();
            doc.removeEventListener('visibilitychange', visibilityChanged);
            stop();
            view.clearTimeout(expiryTimer);
        },
    };
}
