import { SERVICE_PRESETS, applyServicePreset } from './servicePresets.js';

const templatePath = '/admin/v3/service-templates';
const emptyService = () => ({
    kind: '', names: {}, placeIds: [], active: false, channels: ['web'], resources: [], actions: []
});

/**
 * Mounts the saved-template registry. onUse opens a new editor with the returned Service defaults.
 * onTemplatesChanged receives the current page. The built-in presets also remain available separately.
 */
export function mountServiceTemplateView(parent, { request, alive = () => true, onUse, onTemplatesChanged }) {
    function node(parent, tag, text, className) {
        const child = parent.ownerDocument.createElement(tag);
        if (text !== undefined) child.textContent = text;
        if (className) child.className = className;
        parent.append(child);
        return child;
    }
    function button(parent, label, onClick) {
        const child = node(parent, 'button', label, 'secondary-button compact');
        child.type = 'button';
        child.onclick = onClick;
        return child;
    }
    function control(parent, label, tag = 'input') {
        return node(node(parent, 'label', label), tag);
    }
    function option(select, label, value) {
        node(select, 'option', label).value = value;
    }

    const root = node(parent, 'section', undefined, 'stack-form');
    node(root, 'h3', 'Mẫu dịch vụ đã lưu');
    const choice = control(root, 'Mẫu đã lưu', 'select');
    const toolbar = node(root, 'div', undefined, 'v3-toolbar');
    const add = button(toolbar, 'Tạo mẫu', () => edit(null));
    const editButton = button(toolbar, 'Sửa mẫu', () => edit(selected()));
    const use = button(toolbar, 'Dùng mẫu tạo dịch vụ mới', () => void run(async () => {
        const row = selected();
        if (!row || !onUse) return;
        const payload = await post('/' + encodeURIComponent(row.id) + '/use', { expectedRevision: row.revision });
        if (!current()) return;
        await onUse(payload.value, payload.template);
        if (current()) message('Đã mở bản nháp dịch vụ mới từ mẫu.');
    }));
    const archive = button(toolbar, 'Lưu trữ mẫu', () => {
        confirmation.hidden = false;
        confirm.focus();
    });
    const reloadButton = button(toolbar, 'Tải lại mẫu', () => void reload());
    const pagination = node(root, 'div', undefined, 'v3-toolbar');
    const back = button(pagination, 'Trang trước', () => void run(async () => {
        await loadPage(previousOffsets.at(-1), previousOffsets.slice(0, -1));
    }));
    const next = button(pagination, 'Trang sau', () => void run(async () => {
        if (nextOffset !== null) await loadPage(nextOffset, [...previousOffsets, offset]);
    }));
    const selectedSummary = node(root, 'p', undefined, 'field-help');
    const confirmation = node(root, 'div', undefined, 'stack-form');
    confirmation.hidden = true;
    node(confirmation, 'p', 'Mẫu sẽ được gỡ khỏi danh sách đang dùng. Các dịch vụ đã tạo từ mẫu vẫn giữ nội dung của chúng.');
    const archiveActions = node(confirmation, 'div', undefined, 'v3-toolbar');
    const confirm = button(archiveActions, 'Xác nhận lưu trữ', () => void run(async () => {
        const row = selected();
        if (!row) return;
        await post('/' + encodeURIComponent(row.id) + '/archive', { expectedRevision: row.revision });
        if (!current()) return;
        confirmation.hidden = true;
        if (editing?.id === row.id) editor.hidden = true;
        await loadPage(offset, previousOffsets);
        if (current()) message('Đã lưu trữ mẫu.');
    }));
    const cancelArchive = button(archiveActions, 'Hủy lưu trữ', () => {
        confirmation.hidden = true;
        archive.focus();
    });

    const editor = node(root, 'div', undefined, 'stack-form v3-edit-form');
    editor.dataset.scopeEditor = 'service-template';
    editor.hidden = true;
    const heading = node(editor, 'h4', '');
    const info = node(editor, 'div', undefined, 'form-grid two');
    const label = control(info, 'Tên mẫu'); label.maxLength = 120;
    const unit = control(info, 'Đơn vị sức chứa'); unit.maxLength = 80;
    const kind = control(info, 'Mã loại dịch vụ'); kind.maxLength = 48;
    const name = control(info, 'Tên dịch vụ tiếng Việt');
    const starter = control(info, 'Mẫu có sẵn để khởi tạo', 'select');
    option(starter, 'Chọn mẫu có sẵn', '');
    for (const preset of SERVICE_PRESETS) option(starter, preset.label, preset.kind);
    const start = button(info, 'Điền từ mẫu có sẵn', () => {
        if (!starter.value) return;
        if (editing && !parent.ownerDocument.defaultView?.confirm('Thay nội dung dịch vụ trong biểu mẫu bằng mẫu có sẵn?')) return;
        fillService(applyServicePreset(emptyService(), starter.value, { includeResources: true }));
        draftPreview.hidden = true;
    });
    const presetHint = node(editor, 'p', undefined, 'field-help');
    const advanced = node(editor, 'details', undefined, 'v3-details');
    node(advanced, 'summary', 'Tài nguyên, kênh và liên kết');
    const details = control(advanced, 'Các trường dịch vụ khác (JSON)', 'textarea');
    details.rows = 10;
    const actions = node(editor, 'div', undefined, 'v3-toolbar');
    const preview = button(actions, 'Kiểm tra và xem trước', () => void run(async () => {
        draftPreview.hidden = true;
        const result = await post('/preview', readEditor());
        if (!current()) return;
        draftPreview.textContent = JSON.stringify(result.template, null, 2);
        draftPreview.hidden = false;
        message('Mẫu hợp lệ.');
    }));
    const save = button(actions, 'Lưu mẫu', () => void run(async () => {
        const value = readEditor();
        const row = editing
            ? await post('/' + encodeURIComponent(editing.id), { expectedRevision: editing.revision, template: value })
            : await post('', value);
        if (!current()) return;
        editor.hidden = true;
        await loadPage(0, [], row.id);
        if (current()) message(`Đã lưu mẫu, phiên bản ${row.revision}.`);
    }));
    const close = button(actions, 'Đóng', () => {
        editor.hidden = true;
        editing = null;
    });
    const draftPreview = node(editor, 'pre');
    draftPreview.hidden = true;
    draftPreview.style.whiteSpace = 'pre-wrap';
    draftPreview.style.overflowWrap = 'anywhere';
    const status = node(root, 'p', undefined, 'form-message');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');

    let busy = false;
    let disposed = false;
    let editing = null;
    let items = [];
    let offset = 0;
    let previousOffsets = [];
    let nextOffset = null;
    const current = () => !disposed && alive();
    const selected = () => items.find(item => item.id === choice.value);
    const post = (suffix, value) => request(templatePath + suffix, { method: 'POST', body: JSON.stringify(value) });

    function message(text, error = false) {
        status.textContent = text;
        status.classList.toggle('error', error);
    }
    function controls() {
        const row = selected();
        const unavailable = busy || !row;
        choice.disabled = busy || !items.length;
        editButton.disabled = archive.disabled = confirm.disabled = unavailable;
        use.disabled = unavailable || typeof onUse !== 'function';
        back.disabled = busy || !previousOffsets.length;
        next.disabled = busy || nextOffset === null;
        pagination.hidden = !previousOffsets.length && nextOffset === null;
        start.disabled = busy || !starter.value;
        for (const element of [add, reloadButton, cancelArchive, label, unit, kind, name, starter, details, preview, save, close]) {
            element.disabled = busy;
        }
        selectedSummary.textContent = row
            ? [row.value.kind, row.capacityUnit, `Phiên bản ${row.revision}`].filter(Boolean).join(' · ')
            : items.length ? 'Chọn một mẫu để chỉnh sửa hoặc dùng cho dịch vụ mới.' : 'Chưa có mẫu đã lưu.';
    }
    function fillService(service) {
        const { kind: serviceKind, names, ...fields } = service;
        const { vi, ...translations } = names;
        kind.value = serviceKind;
        name.value = vi ?? '';
        details.value = JSON.stringify({ ...fields, names: translations }, null, 2);
    }
    function edit(row) {
        editing = row;
        editor.dataset.scopeAction = row ? 'edit' : 'create';
        label.value = row?.label ?? '';
        unit.value = row?.capacityUnit ?? '';
        starter.value = '';
        presetHint.textContent = '';
        heading.textContent = row ? 'Chỉnh sửa mẫu' : 'Tạo mẫu dịch vụ';
        confirmation.hidden = draftPreview.hidden = true;
        fillService(row?.value ?? emptyService());
        advanced.open = false;
        editor.hidden = false;
        message('');
        controls();
        label.focus();
    }
    function readEditor() {
        let fields;
        try { fields = JSON.parse(details.value); }
        catch { throw Error('Các trường dịch vụ khác phải là JSON hợp lệ.'); }
        if (!fields || typeof fields !== 'object' || Array.isArray(fields) ||
            !fields.names || typeof fields.names !== 'object' || Array.isArray(fields.names)) {
            throw Error('Cần một đối tượng JSON có trường names cho các ngôn ngữ khác.');
        }
        const names = { ...fields.names };
        delete names.vi;
        if (name.value.trim()) names.vi = name.value;
        return { label: label.value, ...(unit.value.trim() && { capacityUnit: unit.value }),
            value: { ...fields, kind: kind.value, names } };
    }
    async function run(work) {
        if (busy || !current()) return;
        busy = true;
        controls();
        message('Đang xử lý…');
        try {
            await work();
            if (current() && status.textContent === 'Đang xử lý…') message('');
        } catch (error) {
            if (current()) message(error?.message || 'Không hoàn tất được thao tác với mẫu dịch vụ.', true);
        } finally {
            busy = false;
            if (current()) controls();
        }
    }
    async function loadPage(pageOffset, history, preferredId = choice.value) {
        const data = await request(`${templatePath}?offset=${pageOffset}`);
        if (!current()) return;
        if (!data.items.length && history.length) return loadPage(history.at(-1), history.slice(0, -1), preferredId);
        items = data.items;
        offset = pageOffset;
        previousOffsets = history;
        nextOffset = data.nextOffset;
        choice.replaceChildren();
        option(choice, 'Chọn mẫu đã lưu', '');
        for (const row of items) option(choice, row.label, row.id);
        if (items.some(row => row.id === preferredId)) choice.value = preferredId;
        confirmation.hidden = true;
        onTemplatesChanged?.(structuredClone(items));
    }
    choice.onchange = () => {
        confirmation.hidden = true;
        controls();
    };
    starter.onchange = () => {
        presetHint.textContent = SERVICE_PRESETS.find(preset => preset.kind === starter.value)?.resourceHint ?? '';
        controls();
    };
    for (const element of [label, unit, kind, name, details]) {
        element.oninput = () => { draftPreview.hidden = true; };
    }
    const reload = () => run(() => loadPage(offset, previousOffsets));
    controls();
    void reload();
    return {
        reload,
        dispose() { disposed = true; root.remove(); },
        getTemplates: () => structuredClone(items)
    };
}
