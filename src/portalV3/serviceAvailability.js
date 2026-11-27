// @ts-check

import { observeServiceAvailability } from './serviceAvailabilityPolling.js';

/** @typedef {import('./publicClient.js').AvailabilityDates} AvailabilityDates */
/** @typedef {import('./publicClient.js').ParkingCounts} ParkingCounts */
/** @typedef {import('./publicClient.js').HotelStay} HotelStay */
/** @typedef {import('./publicClient.js').PublicService} PublicService */
/** @typedef {import('./publicClient.js').ServiceAvailability} ServiceAvailability */

const updateTime = new Intl.DateTimeFormat('vi-VN', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Ho_Chi_Minh' });

/** @param {ParkingCounts} counts */
function parkingCounts(counts) {
    const details = [`Còn ${counts.available} trên ${counts.total} chỗ`, `${counts.occupied} đang sử dụng`];
    if (counts.reserved !== undefined) details.push(`${counts.reserved} đã giữ`);
    if (counts.unavailable !== undefined) details.push(`${counts.unavailable} tạm ngưng`);
    if (counts.unknown !== undefined) details.push(`${counts.unknown} chưa rõ trạng thái`);
    return details.join(' · ');
}

/** @param {HotelStay} stay @param {'stale'} [rateStatus] */
function hotelRoom(stay, rateStatus) {
    if (stay.availableRooms === 0) return 'Hết phòng cho khoảng ngày đã chọn';
    const details = [`Còn ${stay.availableRooms} phòng`];
    if (rateStatus === 'stale') details.push('Giá tham khảo đã hết hiệu lực');
    if (stay.rateMinor !== undefined && stay.currency) {
        const format = new Intl.NumberFormat('vi-VN', { style: 'currency', currency: stay.currency });
        const scale = 10 ** (format.resolvedOptions().maximumFractionDigits ?? 0);
        const unit = stay.rateBasis === 'night' ? ' mỗi đêm' : stay.rateBasis === 'stay' ? ' cho kỳ lưu trú' : '';
        details.push(`Giá tham khảo ${format.format(stay.rateMinor / scale)}${unit}`);
        if (stay.taxes) details.push(stay.taxes === 'included' ? 'Đã gồm thuế' : 'Chưa gồm thuế');
        if (stay.cancellation?.policy === 'non-refundable') details.push('Không hoàn tiền');
        if (stay.cancellation?.policy === 'free-until') details.push(`Hủy miễn phí đến ${updateTime.format(Date.parse(stay.cancellation.deadline))}`);
    }
    return details.join(' · ');
}

/** @param {HTMLElement} card @param {PublicService} service @param {(dates:AvailabilityDates,signal:AbortSignal)=>Promise<ServiceAvailability>} inspect */
export function mountServiceAvailability(card, service, inspect) {
    const doc = card.ownerDocument;
    /** @template {keyof HTMLElementTagNameMap} T @param {T} tag @param {string} [text] */
    function element(tag, text = '') {
        const el = doc.createElement(tag);
        el.textContent = text;
        return el;
    }
    /** @type {Partial<Record<keyof AvailabilityDates, HTMLInputElement>>} */
    const inputs = {};
    const form = element('form');
    const hotel = service.type === 'hotel';
    form.className = 'availability-query';
    if (hotel) {
        for (const [date, title] of /** @type {const} */ ([['checkIn', 'Ngày nhận phòng'], ['checkOut', 'Ngày trả phòng']])) {
            const label = element('label', title);
            const input = element('input');
            input.type = 'date';
            input.required = true;
            label.append(input);
            form.append(label);
            inputs[date] = input;
        }
    }
    const trigger = element('button', hotel ? 'Tra cứu phòng' : 'Xem chỗ còn trống');
    trigger.type = 'submit';
    trigger.className = 'button button--secondary';
    form.append(trigger);
    const status = element('p');
    status.setAttribute('role', 'status');
    const list = element('ul');
    list.hidden = true;
    card.append(form, status, list);
    const resources = new Map(service.resources.map(resource => [resource.key, resource]));
    const unavailable = 'Chưa có dữ liệu khả dụng mới từ hệ thống nguồn.';

    /** @param {string} key @param {string} text */
    function row(key, text) {
        const resource = resources.get(key);
        if (resource) list.append(element('li', `${resource.label} · ${text}`));
    }

    /** @param {ServiceAvailability} result @param {AvailabilityDates} dates */
    function render(result, dates) {
        const fresh = result.readings.filter(reading => reading.status === 'fresh');
        if (hotel) {
            const matched = fresh.filter(reading => reading.kind === 'hotel' && reading.data.checkIn === dates.checkIn
                && reading.data.checkOut === dates.checkOut && resources.has(reading.resourceKey));
            const latest = new Map(matched.map(reading => [reading.resourceKey, reading]));
            for (const [key, resource] of resources) {
                const reading = latest.get(key);
                if (reading?.kind === 'hotel') row(key, hotelRoom(reading.data, reading.rateStatus));
                else if (resource.kind === 'room-type') row(key, 'Chưa xác định tình trạng cho khoảng ngày đã chọn');
            }
            status.textContent = latest.size ? `Kết quả tra cứu lúc ${updateTime.format(Date.parse(result.asOf))}.` : unavailable;
        } else {
            const total = result.total;
            status.textContent = !total || total.status === 'unknown' ? unavailable :
                `${total.status === 'partial' ? 'Số liệu từ các khu vực đã cập nhật. ' : ''}${parkingCounts(total.data)}.`;
            const groups = result.groups ?? [];
            const groupKeys = new Set(groups.map(group => group.resourceKey));
            for (const kind of ['floor', 'zone']) {
                for (const group of groups) {
                    if (resources.get(group.resourceKey)?.kind !== kind) continue;
                    const text = group.status === 'unknown' ? 'Chưa xác định' :
                        `${group.status === 'partial' ? 'Dữ liệu một phần · ' : ''}${parkingCounts(group.data)}`;
                    row(group.resourceKey, text);
                }
            }
            for (const reading of fresh) {
                if (reading.kind === 'parking' && !groupKeys.has(reading.resourceKey)) row(reading.resourceKey, parkingCounts(reading.data));
            }
        }
        list.hidden = !list.childElementCount;
    }

    function clearRows() {
        list.replaceChildren();
        list.hidden = true;
    }

    const reader = observeServiceAvailability(card, {
        kind: hotel ? 'hotel' : 'parking', inspect,
        onState({ dates, result, loading, error }) {
            clearRows();
            trigger.disabled = loading;
            if (result) render(result, dates);
            else status.textContent = loading ? 'Đang tra cứu…' : error ?? '';
        },
    });
    form.addEventListener('input', reader.clear);
    form.addEventListener('submit', event => {
        event.preventDefault();
        if (trigger.disabled) return;
        const dates = hotel ? { checkIn: inputs.checkIn?.value, checkOut: inputs.checkOut?.value } : {};
        if (hotel) {
            const nights = (Date.parse(dates.checkOut ?? '') - Date.parse(dates.checkIn ?? '')) / 86_400_000;
            if (!Number.isInteger(nights) || nights < 1 || nights > 90) {
                status.textContent = 'Chọn ngày nhận và trả phòng cách nhau từ 1 đến 90 đêm.';
                return;
            }
        }
        reader.query(dates);
    });
    return reader.dispose;
}
