// @ts-check

import { PortalV3ClientError } from './publicClient.js';

/** @typedef {import('./publicClient.js').BookingIntent} BookingIntent */
/** @typedef {import('./publicClient.js').BookingResult} BookingResult */
/** @typedef {ReturnType<ReturnType<typeof import('./bookingTracking.js').createBookingTracker>['forAction']>} ActionTracking */

const descriptions = {
    pending: 'Yêu cầu đang chờ. Đối tác xác nhận đặt chỗ trên website của họ.',
    confirmed: 'Đối tác đã xác nhận đặt chỗ. Liên hệ đối tác để thay đổi hoặc hủy.',
    failed: 'Đối tác báo yêu cầu đặt chỗ không thành công.',
    cancelled: 'Đã hủy yêu cầu tại Portal. Nếu đã đặt chỗ bên đối tác, liên hệ đối tác để hủy.',
    expired: 'Yêu cầu đặt chỗ đã hết hạn.',
};

/** @param {HTMLElement} container @param {{label:string, serviceId:string, releaseId:string, expectedUrl:string, tracker:ActionTracking}} options */
export function mountBookingPanel(container, { label, serviceId, releaseId, expectedUrl, tracker }) {
    const doc = container.ownerDocument;
    const panel = doc.createElement('div');
    const controls = doc.createElement('div');
    controls.className = 'booking-controls';
    const status = doc.createElement('p');
    status.setAttribute('role', 'status');
    status.tabIndex = -1;
    const start = doc.createElement('button');
    const refresh = doc.createElement('button');
    const cancel = doc.createElement('button');
    for (const button of [start, refresh, cancel]) {
        button.type = 'button';
        button.className = 'button button--secondary';
    }
    refresh.textContent = 'Cập nhật trạng thái';
    cancel.textContent = 'Hủy yêu cầu';
    const handoff = doc.createElement('a');
    handoff.target = '_blank';
    handoff.rel = 'noopener noreferrer';
    handoff.textContent = 'Tiếp tục đến website đối tác';
    handoff.dataset.metric = 'booking-referral';
    handoff.dataset.entityId = serviceId;
    controls.append(start, handoff, refresh, cancel);
    panel.append(controls, status);
    container.append(panel);

    /** @type {BookingIntent | undefined} */
    let intent;
    /** @type {string | null} */
    let url = null;
    let busy = false;

    function updateControls() {
        const pending = intent?.status === 'pending';
        start.textContent = pending ? 'Lấy lại liên kết đặt chỗ' : intent ? 'Tạo yêu cầu mới' : label;
        start.hidden = pending && url !== null;
        refresh.hidden = !tracker.hasIntent();
        cancel.hidden = !pending;
        handoff.hidden = busy || !pending || url === null;
        if (handoff.hidden) handoff.removeAttribute('href');
        else if (url !== null) handoff.href = url;
        for (const button of [start, refresh, cancel]) button.disabled = busy;
        status.hidden = !status.textContent;
    }

    /** @param {'start'|'refresh'|'cancel'} operation @param {HTMLButtonElement} [trigger] */
    async function act(operation, trigger) {
        if (busy) return;
        const restoreFocus = trigger === doc.activeElement;
        busy = true;
        status.textContent = operation === 'start' ? 'Đang chuẩn bị liên kết đặt chỗ…' : 'Đang cập nhật yêu cầu…';
        updateControls();
        try {
            const result = await (operation === 'start' ? tracker.start(releaseId) : tracker[operation]());
            intent = result.intent;
            if (operation === 'start') url = result.url && new URL(result.url).href === expectedUrl ? expectedUrl : null;
            if (intent.status !== 'pending') url = null;
            status.textContent = descriptions[intent.status];
            if (operation === 'start' && intent.status === 'pending' && !url) {
                status.textContent = 'Liên kết đặt chỗ đã đổi. Tải lại trang để tiếp tục.';
            }
        } catch (error) {
            url = null;
            if (!tracker.hasIntent()) intent = undefined;
            if (operation === 'cancel' && error instanceof PortalV3ClientError && error.code === 'BOOKING_STATE_CONFLICT') {
                /** @type {BookingResult | undefined} */
                const current = await tracker.refresh().catch(() => undefined);
                if (current) intent = current.intent;
            }
            status.textContent = error instanceof PortalV3ClientError ? error.message : 'Không thể cập nhật yêu cầu. Vui lòng thử lại.';
        } finally {
            busy = false;
            updateControls();
            if (restoreFocus && trigger?.hidden && container.isConnected) {
                if (!handoff.hidden) handoff.focus();
                else status.focus();
            }
        }
    }

    start.addEventListener('click', () => void act('start', start));
    refresh.addEventListener('click', () => void act('refresh', refresh));
    cancel.addEventListener('click', () => void act('cancel', cancel));
    updateControls();
    if (tracker.hasIntent()) void act('refresh');
}
