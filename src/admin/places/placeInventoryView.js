import {createPlaceContentEditor} from './placeContentEditor.js';
import {createProfileRegistryView} from './profileRegistryView.js';
import {createPlaceBatchView} from './placeBatchView.js';
import {createPlaceImpactView} from './placeImpactView.js';

const SOURCE_KEY = 'legacy-import:v1';
const FILTER_KEYS = ['q', 'floor', 'category', 'identityKind', 'lifecycle', 'pageSize'];
const kindLabels = {legacy_unknown: 'Chưa phân loại', physical: 'Khu vực vật lý', service: 'Dịch vụ'};
const stateLabels = {published: 'Đang sử dụng', draft: 'Dự thảo', retired: 'Ngừng sử dụng'};

export function createPlaceInventoryView({request, categoryName}) {
  const byId = id => document.getElementById(id);
  let sequence = 0;
  let detailSequence = 0;
  let page = 1;
  let total = 0;
  let items = [];
  let loading = false;
  let filtersDirty = false;
  let loadedPageSize = 25;
  let categoryOptions = [];
  let detailCategoryIds = [];
  let detailCategoryValue = null;
  const message = byId('place-list-message');
  const form = byId('place-filter-form');
  const body = byId('place-list-body');
  const dialog = byId('place-detail-dialog');
  const editor = createPlaceContentEditor({request, container: byId('place-detail-content').parentElement, onCancel: closeDetails});
  const batch = createPlaceBatchView({request,container:byId('section-places')});
  const registry = createProfileRegistryView({request,container:byId('section-places'),onRegistry:data=>batch.setRegistry(data)});
  const impact = createPlaceImpactView({request,container:byId('place-detail-content').parentElement});

  function closeDetails() {
    if (!editor.canLeave()) return;
    detailSequence++; editor.invalidate();impact.invalidate(); dialog.close();
  }

  function updateButtons() {
    byId('place-previous').disabled = loading || filtersDirty || page <= 1;
    byId('place-next').disabled = loading || filtersDirty || page * loadedPageSize >= total;
    byId('place-apply').disabled = loading;
    for (const key of FILTER_KEYS) byId(`place-${key}`).disabled = loading;
  }

  function filterQuery() {
    const query = new URLSearchParams({sourceKey: SOURCE_KEY, page: String(page)});
    for (const key of FILTER_KEYS) {
      const value = byId(`place-${key}`).value.trim();
      if (value) query.set(key, value);
    }
    return query;
  }

  function setOptions(id, defaults, options, selected) {
    byId(id).replaceChildren(...[...defaults, ...options].map(([label, value]) => new Option(label, value)));
    // Keep explicit stale/unknown filter values visible for correction; do not silently drop them.
    if (selected && !Array.from(byId(id).options).some(option => option.value === selected)) {
      byId(id).add(new Option(selected, selected));
    }
    byId(id).value = selected;
  }

  function renderCategories(selected = byId('place-category').value) {
    setOptions('place-category', [['Tất cả danh mục', ''], ['Không gán danh mục', '__none__']],
      categoryOptions.map(category => [categoryName(category.id), String(category.id)]), selected);
  }

  function renderDetailCategory() {
    if (!dialog.open || !detailCategoryValue?.isConnected) return;
    detailCategoryValue.textContent = detailCategoryIds.length
      ? detailCategoryIds.map(categoryName).join(', ') : 'Không gán danh mục';
  }

  function addCell(row, value, className = '') {
    const cell = document.createElement('td');
    cell.textContent = value;
    cell.className = className;
    row.appendChild(cell);
    return cell;
  }

  function render() {
    body.replaceChildren();
    for (const item of items) {
      const row = document.createElement('tr');
      const nameCell = addCell(row, item.name || 'Chưa có tên');
      const legacyId = document.createElement('div');
      legacyId.className = 'field-help';
      legacyId.textContent = `AreaListID: ${item.areaListId}`;
      nameCell.appendChild(legacyId);
      addCell(row, item.placeId, 'place-identity');
      addCell(row, item.mappedinId || '—', 'place-identity');
      addCell(row, item.floor.sourceFloorKey || 'Không gán tầng');
      addCell(row, item.categoryIds.length ? item.categoryIds.map(categoryName).join(', ') : 'Không gán danh mục');
      addCell(row, kindLabels[item.identityKind] || item.identityKind);
      const action = addCell(row, '');
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'secondary-button compact'; button.textContent = 'Xem hồ sơ';
      button.addEventListener('click', () => void showDetails(item));
      action.appendChild(button);
      batch.attachSelection(action,item);
      body.appendChild(row);
    }
    byId('place-list-empty').hidden = loading || items.length > 0;
    byId('place-page-label').textContent = `Trang ${page} / ${Math.max(1, Math.ceil(total / loadedPageSize))}`;
    byId('place-list-count').textContent = `${total.toLocaleString('vi-VN')} hồ sơ`;
    updateButtons();
  }

  async function load({fromLocation = false, writeLocation = false} = {}) {
    void registry.load();
    if (fromLocation) {
      const params = new URLSearchParams(window.location.search);
      for (const key of FILTER_KEYS) {
        const value = params.get(key) || (key === 'pageSize' ? '25' : '');
        const control = byId(`place-${key}`);
        if (control.tagName === 'SELECT') {
          if (value && !Array.from(control.options).some(option => option.value === value)) control.add(new Option(value, value));
        }
        control.value = value;
      }
      page = /^[1-9]\d*$/.test(params.get('page') || '') ? Number(params.get('page')) : 1;
      filtersDirty = false;
    }
    const token = ++sequence;
    if (filtersDirty) page = 1;
    filtersDirty = false;
    loading = true;
    items = [];
    body.replaceChildren();
    byId('place-list-empty').hidden = true;
    byId('place-list-count').textContent = '—';
    byId('place-page-label').textContent = 'Đang tải…';
    byId('section-places').setAttribute('aria-busy', 'true');
    message.classList.remove('error');
    message.textContent = 'Đang tải hồ sơ…';
    updateButtons();
    const query = filterQuery();
    if (writeLocation && window.location.pathname.replace(/\/$/, '') === '/admin/places') {
      const visibleQuery = new URLSearchParams(query); visibleQuery.delete('sourceKey');
      window.history.replaceState({}, '', `/admin/places?${visibleQuery}`);
    }
    try {
      const data = await request(`/admin/places?${query}`);
      if (token !== sequence) return;
      items = data.items; total = data.total; page = data.page; loadedPageSize = data.pageSize;
      setOptions('place-floor', [['Tất cả tầng', ''], ['Không gán tầng', '__none__']],
        data.floorKeys.map(floor => [floor, floor]), query.get('floor') || '');
      message.textContent = '';
      loading = false;
      render();
    } catch (error) {
      if (token !== sequence) return;
      loading = false; total = 0;
      message.classList.add('error');
      message.textContent = error.status === 503
        ? 'Danh sách địa điểm chưa được khởi tạo trên cơ sở dữ liệu hiện tại. Hãy kiểm tra kết nối rồi thử lại.'
        : error.message || 'Không tải được hồ sơ. Vui lòng thử lại.';
      byId('place-list-count').textContent = 'Chưa tải được';
      byId('place-page-label').textContent = '—';
      updateButtons();
    } finally {
      if (token === sequence) byId('section-places').setAttribute('aria-busy', 'false');
    }
  }

  function detailRow(container, label, value) {
    const wrapper = document.createElement('div');
    const term = document.createElement('dt'); term.textContent = label;
    const description = document.createElement('dd'); description.textContent = value || '—';
    wrapper.append(term, description); container.appendChild(wrapper);
    return description;
  }

  async function showDetails(item) {
    if (!editor.canLeave()) return;
    editor.invalidate();
    impact.invalidate();
    detailCategoryIds = []; detailCategoryValue = null;
    const token = ++detailSequence;
    const content = byId('place-detail-content');
    content.replaceChildren();
    byId('place-detail-title').textContent = item.name || 'Hồ sơ chưa có tên';
    byId('place-detail-message').textContent = 'Đang tải hồ sơ…';
    if (!dialog.open) dialog.showModal();
    try {
      const data = await request(`/admin/places/${encodeURIComponent(item.placeId)}?sourceKey=${SOURCE_KEY}`);
      if (token !== detailSequence || !dialog.open) return;
      byId('place-detail-message').textContent = '';
      detailRow(content, 'PlaceId', data.placeId);
      detailRow(content, 'AreaListID', String(data.legacy.areaListId));
      detailRow(content, 'MappedinID', data.legacy.mappedinId);
      detailRow(content, 'Tầng hiện tại', data.geometry.sourceFloorKey || 'Không gán tầng');
      detailCategoryIds = data.categoryAssignments.map(assignment => assignment.SubCategoryID);
      detailCategoryValue = detailRow(content, 'Danh mục', '');
      renderDetailCategory();
      detailRow(content, 'Loại hồ sơ', kindLabels[data.identityKind] || data.identityKind);
      detailRow(content, 'Trạng thái', stateLabels[data.lifecycle] || data.lifecycle);
      for (const [key, label] of [['VN', 'Tên tiếng Việt'], ['EN', 'Tên tiếng Anh'], ['ZH', 'Tên tiếng Trung'], ['JA', 'Tên tiếng Nhật'], ['KO', 'Tên tiếng Hàn']]) {
        detailRow(content, label, data.content[key]);
      }
      editor.open(item.placeId);
      impact.open(item.placeId);
    } catch (error) {
      if (token !== detailSequence || !dialog.open) return;
      byId('place-detail-message').textContent = error.status === 409
        ? 'Hồ sơ đã thay đổi so với bản đối chiếu. Danh sách vẫn hiển thị dữ liệu hiện tại; chưa thể mở bản hồ sơ này.'
        : error.message || 'Không tải được hồ sơ.';
      if (error.status === 409) {editor.open(item.placeId);impact.open(item.placeId);}
    }
  }

  form.addEventListener('submit', event => {event.preventDefault(); page = 1; void load({writeLocation: true});});
  for (const event of ['input', 'change']) form.addEventListener(event, () => {filtersDirty = true; updateButtons();});
  byId('place-refresh').addEventListener('click', () => void load({writeLocation: true}));
  byId('place-previous').addEventListener('click', () => {page--; void load({writeLocation: true});});
  byId('place-next').addEventListener('click', () => {page++; void load({writeLocation: true});});
  byId('place-detail-close').addEventListener('click', closeDetails);
  dialog.addEventListener('cancel', event => {event.preventDefault(); closeDetails();});
  dialog.addEventListener('close', () => {detailSequence++; detailCategoryIds = []; detailCategoryValue = null; editor.invalidate();impact.invalidate();});
  return {
    load,
    canLeave() {return editor.canLeave() && registry.canLeave() && batch.canLeave();},
    setCategories(categories) {
      categoryOptions = categories; renderCategories();
      if (!loading && items.length) render();
      // Init data can arrive after the dialog opens. Refresh only this read-only label;
      // the editor and its dirty values/revision must survive registry hydration.
      renderDetailCategory();
    },
    invalidate() {
      sequence++; detailSequence++; editor.invalidate(); items = []; total = 0; loading = false; body.replaceChildren();
      registry.invalidate();batch.invalidate();impact.invalidate();
      detailCategoryIds = []; detailCategoryValue = null;
      byId('section-places').setAttribute('aria-busy', 'false');
      if (dialog.open) dialog.close();
    }
  };
}
