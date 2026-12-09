import {
    DEFAULT_CLOSING_SOON_MINUTES,
    OPENING_WEEKDAYS,
    evaluateOpeningSchedule,
    formatOpeningLocalDateTime,
    parseOpeningLocalDateTime,
    validateOpeningSchedule
} from '../../../backend/portalV3/openingHours.ts';

const DAY_LABELS = ['Thứ hai', 'Thứ ba', 'Thứ tư', 'Thứ năm', 'Thứ sáu', 'Thứ bảy', 'Chủ nhật'];
const DAY_OPTIONS = OPENING_WEEKDAYS.map((day, index) => [day, DAY_LABELS[index]]);
const STATUS_LABELS = {
    unknown: 'Chưa xác định giờ hoạt động',
    open: 'Đang mở cửa',
    closed: 'Đang đóng cửa',
    'closing-soon': 'Sắp đóng cửa'
};
const SCHEDULE_MODES = [
    ['none', 'Chưa đặt lịch'],
    ['always', 'Mở 24/7'],
    ['daily', 'Cùng giờ mỗi ngày'],
    ['weekly', 'Lịch theo từng ngày']
];

function sameDailyHours(schedule) {
    const first = schedule?.weekly.mon?.[0];
    return first && OPENING_WEEKDAYS.every(day => {
        const hours = schedule.weekly[day];
        return hours?.length === 1 && hours[0].open === first.open && hours[0].close === first.close;
    }) ? first : null;
}

function displayDate(value) {
    return value ? value.split('-').reverse().join('/') : '';
}

function displayClock(value) {
    if (value.endsWith(':00.000')) return value.slice(0, 5);
    return value.replace(/\.000$/, '');
}

export function formatOpeningMoment(value) {
    const [date, time] = formatOpeningLocalDateTime(value).split('T');
    return `${displayClock(time)} ${displayDate(date)}`;
}

function readDate(value) {
    const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value.trim());
    if (!match) throw new Error('Nhập ngày theo định dạng DD/MM/YYYY, ví dụ 15/01/2027.');
    const [, day, month, year] = match;
    return `${year}-${month}-${day}`;
}

export function mountOpeningHoursEditor(container, { schedule = null } = {}) {
    const initial = validateOpeningSchedule(schedule);
    const doc = container.ownerDocument;
    const lifetime = new doc.defaultView.AbortController();
    const { signal } = lifetime;

    function node(tag, text, className) {
        const element = doc.createElement(tag);
        if (text !== undefined) element.textContent = text;
        if (className) element.className = className;
        return element;
    }

    function button(text, action) {
        const control = node('button', text, 'secondary-button compact');
        control.type = 'button';
        control.addEventListener('click', action, { signal });
        return control;
    }

    function field(parent, caption, input) {
        const label = node('label', caption);
        label.append(input);
        parent.append(label);
        return label;
    }

    function input(parent, caption, type, value = '') {
        const control = node('input');
        control.type = type;
        control.value = value;
        field(parent, caption, control);
        return control;
    }

    function select(parent, caption, options, value) {
        const control = node('select');
        for (const [key, label] of options) {
            const option = node('option', label);
            option.value = key;
            control.append(option);
        }
        control.value = value;
        field(parent, caption, control);
        return control;
    }

    function dateField(parent, caption, value) {
        const control = input(parent, caption, 'text', displayDate(value));
        control.placeholder = 'DD/MM/YYYY';
        control.maxLength = 10;
        return control;
    }

    function clockField(parent, caption, value = '') {
        const control = input(parent, caption, 'text', value);
        control.placeholder = 'HH:MM';
        control.maxLength = 5;
        return control;
    }

    function readClock(control) {
        return control.value.trim().replace(/^(\d):/, '0$1:');
    }

    function dateTime(parent, caption, value, optional = false) {
        const group = node('fieldset', undefined, 'hours-moment');
        group.append(node('legend', caption));
        const inputs = node('div', undefined, 'form-grid two');
        group.append(inputs);
        parent.append(group);
        const initialWallTime = value ? formatOpeningLocalDateTime(value) : '';
        const initialDate = initialWallTime.slice(0, 10);
        const initialClock = displayClock(initialWallTime.slice(11));
        const hasSeconds = initialClock.length > 5;
        const date = dateField(inputs, 'Ngày (DD/MM/YYYY)', initialDate);
        const time = clockField(inputs, hasSeconds ? 'Giờ (24h, có giây)' : 'Giờ (24h)', initialClock);
        if (hasSeconds) time.maxLength = 12;
        return {
            group,
            date,
            read() {
                if (!date.value.trim() && !time.value.trim() && optional) return null;
                const hhmm = readClock(time);
                const pattern = hasSeconds ? /^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?$/ : /^([01]\d|2[0-3]):[0-5]\d$/;
                if (!pattern.test(hhmm)) {
                    throw new Error(`Nhập giờ cho “${caption}” theo định dạng 24 giờ, ví dụ 08:00 hoặc 17:00.`);
                }
                const dateValue = readDate(date.value);
                return dateValue === initialDate && hhmm === initialClock ? value : parseOpeningLocalDateTime(`${dateValue}T${hhmm}`);
            }
        };
    }

    const root = node('section', undefined, 'portal-v3-opening-hours stack-form');
    root.lang = 'vi';
    const dailyHours = sameDailyHours(initial);
    const useAlways = dailyHours?.open === '00:00' && dailyHours.close === '24:00';
    const mode = select(root, 'Loại lịch hoạt động', SCHEDULE_MODES,
        initial === null ? 'none' : useAlways ? 'always' : dailyHours ? 'daily' : 'weekly');
    const fields = node('fieldset', undefined, 'form-grid hours-settings');
    fields.append(node('legend', 'Lịch áp dụng · Giờ Việt Nam (UTC+7)'));
    root.append(fields);
    const daily = node('fieldset', undefined, 'form-grid two');
    daily.append(node('legend', 'Khung giờ hằng ngày'));
    const dailyOpen = clockField(daily, 'Giờ mở hằng ngày', dailyHours?.open ?? '08:00');
    const dailyClose = clockField(daily, 'Giờ đóng hằng ngày', dailyHours?.close ?? '17:00');
    fields.append(daily);
    const launch = dateTime(fields, 'Khai trương từ (không bắt buộc)', initial?.startsAt, true);
    launch.group.append(node('p', 'Trước mốc này cửa hàng hiển thị đóng cửa. Từ mốc này, áp dụng lịch đã chọn. Dùng ngày ngoại lệ nếu ngày khai trương có khung giờ riêng.', 'hours-help'));
    const message = node('p', '', 'form-message error');
    message.setAttribute('role', 'alert');
    const previewResult = node('p', '', 'form-message');
    previewResult.setAttribute('role', 'status');

    function markChanged() {
        message.textContent = '';
        previewResult.textContent = '';
    }

    root.addEventListener('input', markChanged, { signal });

    function intervalList(parent, initialIntervals, context) {
        const list = node('div', undefined, 'form-grid');
        const rows = new Set();
        const add = button('Thêm khung giờ', () => {
            addInterval().focus();
            markChanged();
        });
        add.setAttribute('aria-label', `Thêm khung giờ cho ${context}`);
        parent.append(list, add);

        function addInterval(interval = {}) {
            const row = node('div', undefined, 'form-grid three');
            const open = clockField(row, 'Giờ mở', interval.open);
            const close = clockField(row, 'Giờ đóng', interval.close);
            const controls = { open, close };
            const remove = button('Xóa khung giờ', () => {
                rows.delete(controls);
                row.remove();
                add.focus();
                markChanged();
            });
            remove.setAttribute('aria-label', `Xóa khung giờ của ${context}`);
            row.append(remove);
            list.append(row);
            rows.add(controls);
            return open;
        }

        function set(intervals) {
            list.replaceChildren();
            rows.clear();
            for (const interval of intervals) addInterval(interval);
        }

        set(initialIntervals);
        return {
            get: () => Array.from(rows, ({ open, close }) => ({ open: readClock(open), close: readClock(close) })),
            set
        };
    }

    const week = node('fieldset', undefined, 'form-grid');
    week.append(
        node('legend', 'Lịch tuần'),
        node('p', 'Ngày không có khung giờ được tính là đóng cửa. Dùng 22:00–02:00 cho ca qua đêm, hoặc 00:00–24:00 cho cả ngày.', 'hours-help')
    );
    const weekly = new Map(DAY_OPTIONS.map(([day, label]) => {
        const group = node('fieldset', undefined, 'form-grid');
        group.append(node('legend', label));
        week.append(group);
        return [day, intervalList(group, initial?.weekly[day] ?? [], label)];
    }));
    const copyControls = node('div', undefined, 'form-grid three');
    const copyFrom = select(copyControls, 'Sao chép từ', DAY_OPTIONS, 'mon');
    const copyTo = select(copyControls, 'Sao chép sang', [...DAY_OPTIONS, ['all', 'Tất cả các ngày khác']], 'tue');
    copyControls.append(button('Sao chép lịch', () => {
        const ranges = weekly.get(copyFrom.value).get();
        for (const [day, editor] of weekly) {
            if (day !== copyFrom.value && (copyTo.value === 'all' || day === copyTo.value)) editor.set(ranges);
        }
        markChanged();
    }));
    week.append(copyControls);
    fields.append(week);
    let previousMode = mode.value;
    let editedWeek = previousMode === 'weekly';
    week.addEventListener('input', () => { editedWeek = true; }, { signal });
    week.addEventListener('click', event => {
        if (event.target.closest('button')) editedWeek = true;
    }, { signal });
    function syncMode() {
        if (mode.value === 'weekly' && !editedWeek && ['always', 'daily'].includes(previousMode)) {
            const interval = previousMode === 'always' ? { open: '00:00', close: '24:00' }
                : { open: readClock(dailyOpen), close: readClock(dailyClose) };
            for (const editor of weekly.values()) editor.set([interval]);
        }
        previousMode = mode.value;
        fields.hidden = fields.disabled = mode.value === 'none';
        daily.hidden = daily.disabled = mode.value !== 'daily';
        week.hidden = week.disabled = mode.value !== 'weekly';
    }
    mode.addEventListener('change', syncMode, { signal });
    syncMode();
    const advanced = node('details', undefined, 'v3-details');
    advanced.append(node('summary', 'Ngày ngoại lệ, đóng tạm và báo sắp đóng cửa'));
    const advancedFields = node('div', undefined, 'stack-form');
    advanced.append(advancedFields);
    fields.append(advanced);

    function editableList(title, help, addLabel, removeLabel, items, render) {
        const group = node('fieldset', undefined, 'form-grid');
        const list = node('div', undefined, 'form-grid');
        const readers = new Set();
        const add = button(addLabel, () => {
            addItem().focus();
            markChanged();
        });
        group.append(node('legend', title), node('p', help, 'field-help'), list, add);
        advancedFields.append(group);

        function addItem(value = {}) {
            const row = node('div', undefined, 'form-grid');
            const { read, first } = render(row, value);
            row.append(button(removeLabel, () => {
                readers.delete(read);
                row.remove();
                add.focus();
                markChanged();
            }));
            list.append(row);
            readers.add(read);
            return first;
        }

        for (const item of items) addItem(item);
        return () => Array.from(readers, read => read());
    }

    const readExceptions = editableList(
        'Ngày lễ và ngày ngoại lệ', 'Lịch của ngày ngoại lệ thay lịch tuần và ca kéo dài từ hôm trước.',
        'Thêm ngày ngoại lệ', 'Xóa ngày ngoại lệ', initial?.exceptions ?? [], (row, value) => {
            const date = dateField(row, 'Ngày ngoại lệ (DD/MM/YYYY)', value.date);
            const mode = select(row, 'Cách áp dụng', [['closed', 'Đóng cả ngày'], ['hours', 'Dùng khung giờ riêng']], value.closed === true || !value.date ? 'closed' : 'hours');
            const group = node('fieldset', undefined, 'form-grid');
            group.append(node('legend', 'Khung giờ riêng'));
            row.append(group);
            const intervals = intervalList(group, value.intervals ?? [], 'ngày ngoại lệ');
            function syncMode() {
                group.hidden = mode.value === 'closed';
                group.disabled = group.hidden;
            }
            mode.addEventListener('change', syncMode, { signal });
            syncMode();
            return {
                first: date,
                read: () => mode.value === 'closed' ? { date: readDate(date.value), closed: true } : { date: readDate(date.value), intervals: intervals.get() }
            };
        }
    );

    const readClosures = editableList(
        'Đóng cửa tạm thời', 'Khoảng đóng tạm được ưu tiên hơn lịch tuần và ngày ngoại lệ.',
        'Thêm khoảng đóng tạm', 'Xóa khoảng đóng tạm', initial?.temporaryClosures ?? [], (row, value) => {
            const start = dateTime(row, 'Bắt đầu đóng tạm', value.startAt);
            const end = dateTime(row, 'Kết thúc đóng tạm', value.endAt);
            return {
                first: start.date,
                read: () => ({ startAt: start.read(), endAt: end.read() })
            };
        }
    );

    const threshold = input(advancedFields, 'Báo sắp đóng cửa trước bao nhiêu phút', 'number', initial?.closingSoonMinutes ?? DEFAULT_CLOSING_SOON_MINUTES);
    threshold.min = '0';
    threshold.max = '1440';
    threshold.step = '1';
    advancedFields.append(node('p', 'Nhập 0 để tắt trạng thái sắp đóng cửa.', 'hours-help'));

    function getValue() {
        message.textContent = '';
        if (mode.value === 'none') return null;
        try {
            const startsAt = launch.read();
            const interval = mode.value === 'always' ? { open: '00:00', close: '24:00' }
                : { open: readClock(dailyOpen), close: readClock(dailyClose) };
            const weeklyHours = mode.value === 'weekly'
                ? Object.fromEntries(Array.from(weekly, ([day, editor]) => [day, editor.get()]))
                : Object.fromEntries(OPENING_WEEKDAYS.map(day => [day, [interval]]));
            return validateOpeningSchedule({
                weekly: weeklyHours,
                ...(startsAt ? { startsAt } : {}),
                exceptions: readExceptions(),
                temporaryClosures: readClosures(),
                closingSoonMinutes: threshold.valueAsNumber
            });
        } catch (error) {
            if (/ngoại lệ|đóng tạm|ngày \d{4}-\d{2}-\d{2}/i.test(error.message)) advanced.open = true;
            message.textContent = error.message;
            throw error;
        }
    }

    const preview = node('div', undefined, 'form-grid');
    const nowAtMinute = new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString();
    const previewTime = dateTime(preview, 'Thời điểm xem trước', nowAtMinute);
    previewTime.group.append(node('p', 'Chỉ kiểm tra trạng thái tại mốc giờ Việt Nam này. Lịch hoạt động không thay đổi.', 'hours-help'));
    preview.append(button('Xem trạng thái', () => {
        markChanged();
        try {
            const value = getValue();
            const now = new Date(previewTime.read());
            const result = evaluateOpeningSchedule(value, now);
            previewResult.textContent = STATUS_LABELS[result.state];
            if (result.nextChangeAt) {
                previewResult.textContent += ` · Mốc thay đổi tiếp theo lúc ${formatOpeningMoment(result.nextChangeAt)}`;
            }
        } catch (error) {
            message.textContent = error.message;
        }
    }), previewResult);
    root.append(preview, message);
    container.append(root);

    return {
        getValue,
        dispose() {
            lifetime.abort();
            root.remove();
        }
    };
}
