import {
    DEFAULT_CLOSING_SOON_MINUTES,
    OPENING_WEEKDAYS,
    OPENING_HOURS_TIMEZONE,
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

export function mountOpeningHoursEditor(container, { schedule = null } = {}) {
    const initial = validateOpeningSchedule(schedule);
    const doc = container.ownerDocument;
    const lifetime = new doc.defaultView.AbortController();
    const { signal } = lifetime;
    const previewFormat = new Intl.DateTimeFormat('vi-VN', {
        dateStyle: 'short', timeStyle: 'medium', timeZone: OPENING_HOURS_TIMEZONE
    });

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
        if (type === 'datetime-local') control.step = '0.001';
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

    const root = node('section', undefined, 'portal-v3-opening-hours stack-form');
    root.lang = 'vi';
    const enabled = node('input');
    enabled.type = 'checkbox';
    enabled.checked = initial !== null;
    field(root, 'Dùng lịch hoạt động', enabled).className = 'toggle-line';
    const fields = node('fieldset', undefined, 'form-grid');
    fields.append(node('legend', 'Lịch hoạt động theo giờ Việt Nam'));
    root.append(fields);
    const message = node('p', '', 'form-message error');
    message.setAttribute('role', 'alert');
    const previewResult = node('p', '', 'form-message');
    previewResult.setAttribute('role', 'status');

    function markChanged() {
        message.textContent = '';
        previewResult.textContent = '';
    }

    function syncEnabled() {
        fields.hidden = !enabled.checked;
        fields.disabled = !enabled.checked;
    }

    root.addEventListener('input', markChanged, { signal });
    enabled.addEventListener('change', syncEnabled, { signal });
    syncEnabled();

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
            const open = input(row, 'Giờ mở', 'text', interval.open);
            const close = input(row, 'Giờ đóng', 'text', interval.close);
            open.placeholder = close.placeholder = 'HH:MM';
            open.maxLength = close.maxLength = 5;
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
            get: () => Array.from(rows, ({ open, close }) => ({ open: open.value.trim(), close: close.value.trim() })),
            set
        };
    }

    const week = node('fieldset', undefined, 'form-grid');
    week.append(
        node('legend', 'Lịch tuần'),
        node('p', 'Nhập 22:00 đến 02:00 cho ca qua đêm. Nhập 00:00 đến 24:00 để mở cả ngày.', 'field-help')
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

    function editableList(title, help, addLabel, removeLabel, items, render) {
        const group = node('fieldset', undefined, 'form-grid');
        const list = node('div', undefined, 'form-grid');
        const readers = new Set();
        const add = button(addLabel, () => {
            addItem().focus();
            markChanged();
        });
        group.append(node('legend', title), node('p', help, 'field-help'), list, add);
        fields.append(group);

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
            const date = input(row, 'Ngày ngoại lệ', 'date', value.date);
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
                read: () => mode.value === 'closed' ? { date: date.value, closed: true } : { date: date.value, intervals: intervals.get() }
            };
        }
    );

    const readClosures = editableList(
        'Đóng cửa tạm thời', 'Khoảng đóng tạm được ưu tiên hơn lịch tuần và ngày ngoại lệ.',
        'Thêm khoảng đóng tạm', 'Xóa khoảng đóng tạm', initial?.temporaryClosures ?? [], (row, value) => {
            const start = input(row, 'Bắt đầu đóng tạm', 'datetime-local', value.startAt ? formatOpeningLocalDateTime(value.startAt) : '');
            const end = input(row, 'Kết thúc đóng tạm', 'datetime-local', value.endAt ? formatOpeningLocalDateTime(value.endAt) : '');
            return {
                first: start,
                read: () => ({ startAt: parseOpeningLocalDateTime(start.value), endAt: parseOpeningLocalDateTime(end.value) })
            };
        }
    );

    const threshold = input(fields, 'Báo sắp đóng cửa trước bao nhiêu phút', 'number', initial?.closingSoonMinutes ?? DEFAULT_CLOSING_SOON_MINUTES);
    threshold.min = '0';
    threshold.max = '1440';
    threshold.step = '1';
    fields.append(node('p', 'Nhập 0 để tắt trạng thái sắp đóng cửa.', 'field-help'));

    function getValue() {
        message.textContent = '';
        if (!enabled.checked) return null;
        try {
            return validateOpeningSchedule({
                weekly: Object.fromEntries(Array.from(weekly, ([day, editor]) => [day, editor.get()])),
                exceptions: readExceptions(),
                temporaryClosures: readClosures(),
                closingSoonMinutes: threshold.valueAsNumber
            });
        } catch (error) {
            message.textContent = error.message;
            throw error;
        }
    }

    const preview = node('fieldset', undefined, 'form-grid');
    preview.append(node('legend', 'Xem trước theo giờ Việt Nam'));
    const previewTime = input(preview, 'Thời điểm xem trước', 'datetime-local');
    preview.append(button('Xem trạng thái', () => {
        markChanged();
        try {
            const value = getValue();
            const now = new Date(parseOpeningLocalDateTime(previewTime.value));
            const result = evaluateOpeningSchedule(value, now);
            previewResult.textContent = STATUS_LABELS[result.state];
            if (result.nextChangeAt) {
                previewResult.textContent += ` · Mốc thay đổi tiếp theo lúc ${previewFormat.format(new Date(result.nextChangeAt))}`;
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
