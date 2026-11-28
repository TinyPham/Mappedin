import {placePicker} from '../portalV3/commerceEditor.js';

const base = '/admin/v3/store-access';
const actions = [
  ['place:edit', 'Sửa hồ sơ'],
  ['campaign:submit', 'Gửi duyệt'],
  ['campaign:publish', 'Tự đăng']
];

function element(parent, tag, text, properties) {
  const node = Object.assign(parent.ownerDocument.createElement(tag), properties);
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

function field(parent, label, properties, tag = 'input') {
  return element(element(parent, 'label', label), tag, undefined, properties);
}

function button(parent, label, type = 'button') {
  return element(parent, 'button', label, {
    type, className: type === 'submit' ? 'primary-button' : 'secondary-button'
  });
}

function status(parent) {
  const node = element(parent, 'p', '', {className: 'form-message'});
  node.setAttribute('role', 'status');
  return (text = '', error = false) => {
    node.textContent = text;
    node.classList.toggle('error', error);
  };
}

function storeError(error) {
  return error.code === 'REVISION_CONFLICT'
    ? 'Dữ liệu đã thay đổi. Hãy tải lại và kiểm tra trước khi lưu.'
    : error.message || 'Không hoàn tất được thao tác.';
}

export function createStoreAccessEditor({groupsRoot, scopeRoot, request, onScopeLoaded}) {
  const post = (path, value) => request(base + path, {method: 'POST', body: JSON.stringify(value)});
  let active = false;
  let generation = 0;
  let catalog = null;
  let groupFields, groupMessage, groupEditor;
  let accountId = null;
  let scopeGeneration = 0;
  let scope = null;
  let scopeDraft = null;
  let scopeBusy = false;
  let scopeFields, scopeMessage;

  function renderGroups(id = '') {
    groupEditor.replaceChildren();
    if (!catalog) return;
    const selected = catalog.groups.find(group => group.id === id);
    const groupSelect = field(groupEditor, 'Nhóm cửa hàng', {}, 'select');
    element(groupSelect, 'option', 'Tạo nhóm mới', {value: ''});
    for (const group of catalog.groups) element(groupSelect, 'option', group.name, {value: group.id});
    groupSelect.value = selected?.id ?? '';
    groupSelect.addEventListener('change', () => {
      groupMessage();
      renderGroups(groupSelect.value);
    });
    const name = field(groupEditor, 'Tên nhóm', {value: selected?.name ?? '', required: true, maxLength: 120});
    const readPlaces = placePicker(groupEditor, catalog.places, selected?.placeIds);
    button(element(groupEditor, 'div', undefined, {className: 'form-actions'}), 'Lưu nhóm', 'submit');
    name.form.onsubmit = event => {
      event.preventDefault();
      if (groupFields.disabled) return;
      void runGroup(async () => {
        const group = await post('/groups', {
          id: selected?.id ?? null, expectedRevision: selected?.revision ?? 0,
          name: name.value.trim(), placeIds: readPlaces()
        });
        return {catalog: {...catalog, groups: selected
          ? catalog.groups.map(row => row.id === group.id ? group : row)
          : [...catalog.groups, group]}, selected: group.id, message: 'Đã lưu nhóm cửa hàng.'};
      });
    };
  }

  async function runGroup(work) {
    const token = generation;
    groupFields.disabled = true;
    groupMessage('Đang xử lý…');
    try {
      const result = await work();
      if (!active || generation !== token) return;
      catalog = result.catalog;
      renderGroups(result.selected);
      renderScope();
      groupMessage(result.message);
    } catch (error) {
      if (active && generation === token) groupMessage(storeError(error), true);
    } finally {
      if (active && generation === token) groupFields.disabled = false;
    }
  }

  function loadCatalog(selected) {
    return runGroup(async () => ({catalog: await request(base + '/catalog'), selected}));
  }

  function useScope(data, previousRevision) {
    scope = data;
    scopeDraft = {restricted: data.restricted, grants: new Map(data.grants.map(grant =>
      [grant.targetType + ':' + grant.targetId, grant]))};
    onScopeLoaded(accountId, data, previousRevision);
    renderScope();
  }

  function renderScope() {
    if (!scopeFields || !catalog || !scopeDraft) return;
    scopeFields.replaceChildren();
    const restrictedLabel = element(scopeFields, 'label', undefined, {className: 'toggle-line'});
    const restricted = element(restrictedLabel, 'input', undefined, {type: 'checkbox', checked: scopeDraft.restricted});
    restrictedLabel.append('Giới hạn theo cửa hàng được giao');
    const targets = element(scopeFields, 'fieldset', undefined, {className: 'store-settings-fields stack-form'});
    targets.hidden = targets.disabled = !restricted.checked;
    restricted.addEventListener('change', () => {
      scopeDraft.restricted = restricted.checked;
      targets.hidden = targets.disabled = !restricted.checked;
    });

    const filter = field(targets, 'Lọc cửa hàng và nhóm', {type: 'search'});
    filter.addEventListener('keydown', event => {if (event.key === 'Enter') event.preventDefault();});
    const table = element(element(targets, 'div', undefined, {className: 'table-wrap'}), 'table', undefined,
      {className: 'account-permission-table store-grant-table'});
    const header = element(element(table, 'thead'), 'tr');
    for (const label of ['Cửa hàng hoặc nhóm', 'Xem', ...actions.map(([, label]) => label)]) {
      element(header, 'th', label, {scope: 'col'});
    }
    const body = element(table, 'tbody');
    const rows = [];
    for (const [type, label, items] of [
      ['place', 'Cửa hàng trực tiếp', catalog.places], ['group', 'Nhóm cửa hàng', catalog.groups]
    ]) {
      const names = new Map(items.map(({id, name}) => [id, name]));
      for (const grant of scopeDraft.grants.values()) {
        if (grant.targetType === type && !names.has(grant.targetId)) names.set(grant.targetId, grant.targetId);
      }
      for (const [id, name] of names) {
        const row = element(body, 'tr');
        const title = element(row, 'th', name, {scope: 'row'});
        element(title, 'small', label);
        rows.push({row, search: `${name} ${label} ${id}`.toLocaleLowerCase('vi')});
        const key = type + ':' + id;
        const prior = scopeDraft.grants.get(key);
        const box = (name, checked) => {
          const input = element(element(row, 'td'), 'input', undefined, {type: 'checkbox', checked});
          input.setAttribute('aria-label', name);
          return input;
        };
        const view = box('Xem', Boolean(prior));
        const actionBoxes = actions.map(([action, label]) => [action, box(label, prior?.actions.includes(action) ?? false)]);
        function syncGrant() {
          if (view.checked) {
            scopeDraft.grants.set(key, {targetType: type, targetId: id,
              actions: actionBoxes.filter(([, input]) => input.checked).map(([action]) => action)});
          } else {
            scopeDraft.grants.delete(key);
          }
        }
        view.addEventListener('change', () => {
          if (!view.checked) for (const [, input] of actionBoxes) input.checked = false;
          syncGrant();
        });
        for (const [, input] of actionBoxes) input.addEventListener('change', () => {
          if (input.checked) view.checked = true;
          syncGrant();
        });
      }
    }
    const empty = element(targets, 'p', 'Không tìm thấy cửa hàng hoặc nhóm.', {className: 'field-help', hidden: rows.length > 0});
    filter.addEventListener('input', () => {
      const query = filter.value.trim().toLocaleLowerCase('vi');
      for (const {row, search} of rows) row.hidden = !search.includes(query);
      empty.hidden = rows.some(({row}) => !row.hidden);
    });
    button(element(scopeFields, 'div', undefined, {className: 'form-actions'}), 'Lưu phạm vi', 'submit');
    scopeFields.disabled = scopeBusy;
  }

  async function runScope(work, previousRevision) {
    if (!active || !accountId || scopeBusy) return;
    const token = scopeGeneration;
    scopeFields.disabled = scopeBusy = true;
    scopeMessage('Đang xử lý…');
    try {
      const result = await work('/accounts/' + encodeURIComponent(accountId));
      if (token !== scopeGeneration) return;
      useScope(result, previousRevision);
      scopeMessage(previousRevision === undefined ? '' : 'Đã lưu phạm vi cửa hàng.');
    } catch (error) {
      if (token === scopeGeneration) scopeMessage(storeError(error), true);
    } finally {
      if (token === scopeGeneration) scopeFields.disabled = scopeBusy = false;
    }
  }

  function selectAccount(id) {
    ++scopeGeneration;
    accountId = id;
    scope = scopeDraft = scopeFields = null;
    scopeBusy = false;
    scopeRoot.replaceChildren();
    scopeRoot.hidden = !active || id === null;
    if (scopeRoot.hidden) return;
    element(scopeRoot, 'h3', 'Phạm vi cửa hàng');
    const toolbar = element(scopeRoot, 'div', undefined, {className: 'form-actions'});
    const reload = button(toolbar, 'Tải lại phạm vi');
    const load = () => runScope(path => request(base + path));
    reload.addEventListener('click', () => void load());
    scopeMessage = status(scopeRoot);
    const form = element(scopeRoot, 'form');
    scopeFields = element(form, 'fieldset', undefined, {className: 'store-settings-fields stack-form'});
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!scopeDraft || !catalog) return;
      const {restricted, grants} = scopeDraft;
      const expectedRevision = scope.revision;
      void runScope(path => post(path, {restricted, expectedRevision, grants: [...grants.values()]}), expectedRevision);
    });
    void load();
  }

  function open() {
    active = true;
    groupsRoot.hidden = false;
    element(groupsRoot, 'h3', 'Nhóm cửa hàng');
    groupMessage = status(groupsRoot);
    const form = element(groupsRoot, 'form');
    groupFields = element(form, 'fieldset', undefined, {className: 'store-settings-fields stack-form'});
    const toolbar = element(groupFields, 'div', undefined, {className: 'form-actions'});
    button(toolbar, 'Tải lại danh mục cửa hàng').addEventListener('click', () => {
      void loadCatalog(groupEditor.querySelector('select')?.value);
    });
    groupEditor = element(groupFields, 'div', undefined, {className: 'stack-form'});
    void loadCatalog();
  }

  function close() {
    ++generation;
    active = false;
    catalog = null;
    groupsRoot.hidden = true;
    groupsRoot.replaceChildren();
    selectAccount(null);
  }

  return {open, close, selectAccount};
}
