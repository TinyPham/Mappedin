import { toLocationEditor, diffLocationEditor } from '../../src/admin/locations/locationAdapter.js';
import { resolveMapAdminEntry } from '../../src/admin/mapAdminEntry.js';
import { normalizeLocationRecord } from "../../src/data/categoryPanelData.js";

type initAdminUIContext = {
  readonly TranslationManager: typeof import('./index').TranslationManager;
  readonly getApiBaseUrl: () => string;
  readonly isAdminLoginRequested: boolean;
  readonly isViewOnly: boolean;
  readonly mapUsesSameOrigin: boolean;
  readonly showAdminLoginDialog: () => void;
};

export function initAdminUI(context: initAdminUIContext, allMapObjects: any[]) {
  const { TranslationManager, getApiBaseUrl, isAdminLoginRequested, mapUsesSameOrigin, showAdminLoginDialog } = context;

  const modal = document.getElementById('admin-info-modal') as HTMLElement;
  const btnOpen = document.getElementById('btn-open-admin-info') as HTMLElement;
  const btnClose = document.getElementById('btn-close-admin') as HTMLElement;
  const btnCancel = document.getElementById('btn-cancel-admin') as HTMLElement;
  const select = document.getElementById('admin-area-select') as HTMLSelectElement;
  const adminForm = document.getElementById('admin-form') as HTMLElement;
  const searchFilter = document.getElementById('admin-search-filter') as HTMLInputElement;
  const btnRefresh = document.getElementById('btn-refresh-areas') as HTMLButtonElement;
  const btnSave = document.getElementById('btn-save-admin') as HTMLButtonElement;
  let authoritativeLocation: any = null;
  let locationRequestSequence = 0;
  const notice = document.createElement('div');
  notice.setAttribute('role', 'status');
  notice.setAttribute('aria-live', 'polite');
  notice.style.cssText = 'margin:8px 0;font-size:13px;color:#475569;white-space:pre-wrap;';
  adminForm?.before(notice);
  const setNotice = (message: string, error = false) => {
    notice.textContent = message;
    notice.style.color = error ? '#b91c1c' : '#475569';
  };

  // Store data for handlers to use latest version
  (window as any).allMapObjects = allMapObjects;

  // Image Upload Logic
  const imgInput = document.getElementById('admin-image-url') as HTMLInputElement;
  const fileInput = document.getElementById('admin-image-upload') as HTMLInputElement;
  const btnTriggerUpload = document.getElementById('btn-trigger-upload') as HTMLButtonElement;
  const imgPreview = document.getElementById('admin-image-preview') as HTMLImageElement;
  const noImageText = document.getElementById('no-image-text') as HTMLElement;
  const uploadStatus = document.getElementById('upload-status') as HTMLElement;

  if (!modal || !btnOpen) return;

  // Prevent double init
  if ((btnOpen as any).isInitialized) {
    if (!modal.classList.contains('hidden')) {
      populateAreaSelect(searchFilter?.value || '');
    }
    return;
  }
  (btnOpen as any).isInitialized = true;

  // FORCE UPDATE BUTTON STYLES (To bypass HTML caching)
  if (btnTriggerUpload) {
    btnTriggerUpload.style.backgroundColor = '#085ebb';
    btnTriggerUpload.style.color = 'white';
  }
  const btnSaveEl = document.getElementById('btn-save-admin');
  if (btnSaveEl) {
    btnSaveEl.style.backgroundColor = '#085ebb';
    btnSaveEl.style.color = 'white';
  }

  // Open Modal
  btnOpen.onclick = async () => {
    // Close other modals
    const modelPicker = document.getElementById("model-picker-modal");
    const btnAddModel = document.getElementById("btn-add-model");
    const classificationModal = document.getElementById("classification-modal");
    const btnOpenClassification = document.getElementById("btn-open-classification");

    modelPicker?.classList.add("hidden");
    btnAddModel?.classList.remove("active");
    classificationModal?.classList.add("hidden");
    btnOpenClassification?.classList.remove("active");

    if (modal.classList.contains('hidden')) {
      modal.classList.remove('hidden');
      btnOpen.classList.add('active');

      if (searchFilter) searchFilter.value = "";
      populateAreaSelect();

      // Apply translations to modal content
      TranslationManager.applyTranslations();

      // Focus search
      setTimeout(() => searchFilter?.focus(), 100);
    } else {
      closeModal();
    }
  };

  // Close Modal
  const closeModal = () => {
    locationRequestSequence++;
    authoritativeLocation = null;
    modal.classList.add('hidden');
    adminForm.style.display = 'none';
    select.value = "";

    // Remove Highlight
    btnOpen.classList.remove('active');
    btnOpen.style.backgroundColor = '';
    btnOpen.style.color = '';
  };
  btnClose.onclick = closeModal;
  btnCancel.onclick = closeModal;

  // Populate Select
  function populateAreaSelect(filterText = "") {
    const currentId = select.value;
    const placeholder = TranslationManager.t('select_area_placeholder', '-- Chọn khu vực --');
    select.innerHTML = `<option value="">${placeholder}</option>`;
    const lowerFilter = filterText.toLowerCase();
    const objects = (window as any).allMapObjects || allMapObjects;

    // Map objects to display items with localized names
    const items = objects
      .map((obj: any) => {
        const name = TranslationManager.getName(obj) || obj.name;
        return { id: obj.id, name: name, rawObj: obj };
      })
      .filter((item: any) => item.name && item.name.trim().length > 0);

    // Sort objects by name (Natural Sort)
    items.sort((a: any, b: any) => a.name!.localeCompare(b.name!, undefined, { numeric: true, sensitivity: 'base' }));

    let foundCurrent = false;
    items.forEach((item: any) => {
      // Filter logic
      if (filterText && !item.name!.toLowerCase().includes(lowerFilter)) return;

      const opt = document.createElement('option');
      opt.value = item.id;
      opt.textContent = item.name!;
      if (item.id === currentId) {
        opt.selected = true;
        foundCurrent = true;
      }
      select.appendChild(opt);
    });

    if (currentId && !foundCurrent && !filterText) {
      // If we had a selection but it was filtered out, keep the form but show alert?
      // Actually, if filterText is empty and we lost it, it shouldn't happen unless data changed.
    }
  }

  // Search Filter
  if (searchFilter) {
    searchFilter.addEventListener('input', (e) => {
      populateAreaSelect((e.target as HTMLInputElement).value);
    });
  }

  if (btnRefresh) {
    btnRefresh.onclick = async () => {
      populateAreaSelect(searchFilter.value);
      if (select.value) await loadAreaData(select.value);
    };
  }


  // Handle Selection Change
  select.onchange = async () => {
    const id = select.value;
    authoritativeLocation = null;
    btnSave.disabled = true;
    locationRequestSequence++;
    if (!id) {
      adminForm.style.display = 'none';
      setNotice('Chọn một địa điểm để xem dữ liệu đang lưu.');
      if (searchFilter) searchFilter.value = "";
      return;
    }

    // Sync search filter text to match selection
    if (searchFilter) {
      searchFilter.value = select.options[select.selectedIndex].text;
    }

    adminForm.style.display = 'flex';
    await loadAreaData(id);
  };


  // Name inputs
  const nameInputs = {
    vi: document.getElementById('name-vi') as HTMLInputElement,
    en: document.getElementById('name-en') as HTMLInputElement,
    zh: document.getElementById('name-zh') as HTMLInputElement,
    ja: document.getElementById('name-ja') as HTMLInputElement,
    ko: document.getElementById('name-ko') as HTMLInputElement
  };

  // Load Data
  const loadAreaData = async (id: string) => {
    const sequence = ++locationRequestSequence;
    authoritativeLocation = null;
    btnSave.disabled = true;
    setNotice(`Đang tải hồ sơ ${id} từ database...`);
    try {
      const apiBase = getApiBaseUrl();
      const response = await fetch(`${apiBase}/admin/locations/${encodeURIComponent(id)}`, { credentials: 'include' });
      const data = await response.json();
      if (sequence !== locationRequestSequence || select.value !== id) return;
      if (!response.ok) throw Object.assign(new Error(data.error || 'Không đọc được hồ sơ.'), { status: response.status });
      const location = toLocationEditor(data) as ReturnType<typeof toLocationEditor> & {
        id: number;
        mappedinId: string;
        revision: string;
        translations: Record<string, { name: string; description: string; locationDetail: string }>;
      };
      if (!location.revision || location.mappedinId !== id) throw new Error('Hồ sơ chưa có identity/revision hợp lệ.');
      authoritativeLocation = location;
      for (const lang of ['vn', 'en', 'zh', 'ja', 'ko']) {
        const suffix = lang === 'vn' ? 'vi' : lang;
        (document.getElementById(`name-${suffix}`) as HTMLInputElement).value = location.translations[lang].name;
        (document.getElementById(`info-${suffix}`) as HTMLTextAreaElement).value = location.translations[lang].description;
        (document.getElementById(`detail-${suffix}`) as HTMLInputElement).value = location.translations[lang].locationDetail;
      }
      (document.getElementById('phone-global') as HTMLInputElement).value = location.phone || '';
      (document.getElementById('hours-global') as HTMLInputElement).value = location.hours || '';
      imgInput.value = location.image || '';
      updateImagePreview(location.image || '');
      btnSave.disabled = false;
      setNotice(`Mappedin ID: ${id} · AreaListID: ${location.id} · Dữ liệu gốc đã tải.`);
    } catch (error: any) {
      if (sequence !== locationRequestSequence) return;
      setNotice(error.status === 409 ? `ID ${id} có nhiều bản ghi nguồn (409). Hồ sơ bị khóa chỉnh sửa.` : (error.message || 'Lỗi tải dữ liệu.'), true);
    }
  };

  // Switch Tabs (Event Delegation)
  const modalEl = document.getElementById('admin-info-modal');
  if (modalEl) {
    modalEl.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('.tab-btn');
      if (!btn) return;

      console.log('Tab clicked:', btn);

      // Remove active class from all tabs
      modalEl.querySelectorAll('.tab-btn').forEach(b => {
        b.classList.remove('active');
        (b as HTMLElement).style.borderBottom = '2px solid transparent';
        (b as HTMLElement).style.fontWeight = 'normal';
      });
      btn.classList.add('active');
      (btn as HTMLElement).style.borderBottom = '2px solid #085ebb';
      (btn as HTMLElement).style.fontWeight = '600';

      // Show specific content
      const lang = (btn as HTMLElement).dataset.lang;
      console.log('Switching to language:', lang);
      modalEl.querySelectorAll('.tab-content').forEach(c => (c as HTMLElement).style.display = 'none');

      const content = document.getElementById(`tab-content-${lang}`);
      if (content) {
        content.style.display = 'block';
      } else {
        console.error(`Content not found for lang: ${lang}`);
      }
    });
  }

  // Image Preview (Simplified)
  const updateImagePreview = (url: string) => {
    console.log("Loading preview:", url);
    if (url && url.length > 5) {
      imgPreview.src = url;
      imgPreview.style.display = 'block';
      noImageText.style.display = 'none';
    } else {
      imgPreview.src = "";
      imgPreview.style.display = 'none';
      noImageText.style.display = 'block';
      noImageText.textContent = "No Image";
    }
  };

  imgPreview.onerror = () => {
    console.warn("Direct image load failed:", imgPreview.src);
    imgPreview.style.display = 'none';
    noImageText.style.display = 'block';
    noImageText.textContent = "Lỗi tải ảnh";
  };

  imgInput.addEventListener('input', () => updateImagePreview(imgInput.value));

  btnTriggerUpload.onclick = () => fileInput.click();

  fileInput.onchange = () => {
    const file = fileInput.files?.[0];
    if (!file) return;

    uploadStatus.textContent = "Đang upload...";
    const reader = new FileReader();
    reader.onload = async (e) => {
      const base64 = e.target?.result as string;
      try {
        const apiBase = getApiBaseUrl();
        const apiOrigin = apiBase.endsWith('/api') ? apiBase.slice(0, -4) : apiBase;

        const res = await fetch(`${apiOrigin}/api/upload-image`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ image: base64, filename: file.name })
        });
        const data = await res.json();
        if (data.url) {
          // Robust URL handling: ensure the URL uses the same host user is currently on
          let finalUrl = data.url;
          if ((finalUrl.includes('localhost:3002') || finalUrl.includes('127.0.0.1:3002')) && (mapUsesSameOrigin || !window.location.hostname.includes('localhost'))) {
            const apiBase = getApiBaseUrl();
            const apiOrigin = apiBase.endsWith('/api') ? apiBase.slice(0, -4) : apiBase;
            finalUrl = finalUrl.replace(/http:\/\/(localhost|127\.0\.0\.1):3002/g, apiOrigin);
          }

          imgInput.value = finalUrl;
          updateImagePreview(finalUrl);
          uploadStatus.textContent = "Upload thành công!";
          setTimeout(() => uploadStatus.textContent = "", 3000);
        } else {
          uploadStatus.textContent = "Lỗi: " + (data.error || "Unknown");
        }
      } catch (err) {
        console.error(err);
        uploadStatus.textContent = "Lỗi kết nối server!";
      }
      // Reset input so same file can be selected again
      fileInput.value = "";
    };
    reader.readAsDataURL(file);
  };

  // Save Data
  if (btnSave) {
    btnSave.onclick = async () => {
      const id = select.value;
      if (!id || !authoritativeLocation || authoritativeLocation.mappedinId !== id || context.isViewOnly) return;

      const before = authoritativeLocation;
      const sequence = locationRequestSequence;
      const after = { ...before, phone: (document.getElementById('phone-global') as HTMLInputElement).value,
        hours: (document.getElementById('hours-global') as HTMLInputElement).value,
        image: imgInput.value,
        translations: Object.fromEntries(['vn', 'en', 'zh', 'ja', 'ko'].map(lang => {
          const suffix = lang === 'vn' ? 'vi' : lang;
          return [lang, { name: (document.getElementById(`name-${suffix}`) as HTMLInputElement).value,
            description: (document.getElementById(`info-${suffix}`) as HTMLTextAreaElement).value,
            locationDetail: (document.getElementById(`detail-${suffix}`) as HTMLInputElement).value }];
        })) };
      const patch = diffLocationEditor(before, after);
      if (!Object.keys(patch).length) return setNotice('Không có thay đổi cần lưu.');

      const originalText = TranslationManager.t('save_changes_btn', 'Lưu Thay Đổi');
      btnSave.textContent = "⏳ " + TranslationManager.t('saving_status', 'Đang lưu...');
      btnSave.disabled = true;
      select.disabled = true;
      setNotice('Đang lưu thay đổi có kiểm tra phiên bản...');

      try {
        const apiBase = getApiBaseUrl();
        const endpoint = `${apiBase}/admin/locations/${encodeURIComponent(id)}`;
        const res = await fetch(endpoint, {
          method: 'PATCH',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ expectedRevision: before.revision, patch })
        });
        const data = await res.json();
        if (!res.ok) throw Object.assign(new Error(data.error || 'Lưu thất bại.'), { status: res.status });
        const readback = await fetch(endpoint, { credentials: 'include' });
        const verified = await readback.json();
        if (!readback.ok || verified.revision !== data.revision) throw new Error('Dữ liệu đã lưu nhưng không thể đối chiếu readback. Cần tải lại trước khi tiếp tục.');
        if (sequence !== locationRequestSequence) return;
        authoritativeLocation = toLocationEditor(verified);
        const existing = TranslationManager.data.locations?.[id] || {};
        TranslationManager.data.locations[id] = normalizeLocationRecord({
          ...existing, AreaListID: verified.id, MappedinID: id, FloorID: verified.floorId,
          names: verified.names, descriptions: verified.descriptions, locationDetail: verified.locationDetail,
          image: verified.uiImage, phone: verified.phone, openingHours: verified.openingHours
        });
        TranslationManager.applyTranslations();
        (window as any).updateMarkersForCurrentFloor?.();
        window.dispatchEvent(new Event('language-change'));
        setNotice('Đã lưu, đọc lại và cập nhật dữ liệu hiển thị trong phiên này.');
      } catch (err: any) {
        console.error(err);
        if (sequence === locationRequestSequence) setNotice(err.status === 409
          ? 'Xung đột phiên bản hoặc ID trùng (409). Nội dung đang nhập được giữ lại; tải lại hồ sơ sau khi sao chép thay đổi cần giữ.'
          : (err.message || 'Lỗi kết nối server.'), true);
      } finally {
        btnSave.textContent = originalText;
        select.disabled = false;
        btnSave.disabled = !authoritativeLocation || sequence !== locationRequestSequence;
      }
    };
  }



  // Auto-open login if URL has ?admin=true; this must not grant admin rights by itself.
  try {
    if (isAdminLoginRequested && context.isViewOnly) {
      showAdminLoginDialog();
    } else if (!context.isViewOnly && resolveMapAdminEntry(window.location.search).action === 'edit-location') {
      const entry = resolveMapAdminEntry(window.location.search);
      modal.classList.remove('hidden');
      populateAreaSelect();
      const target = [...select.options].find(o => o.value === entry.mappedinId);
      if (target) {
        select.value = target.value;
        void select.onchange?.(new Event('change') as any);
      } else {
        setNotice('Không tìm thấy Mappedin ID trên bản đồ. Kiểm tra lại đường dẫn.', true);
      }
      btnOpen.classList.add('active');
    }
  } catch (e) { }
  // Listen for language changes to update the dropdown names dynamically
  window.addEventListener('language-change', () => {
    if (!modal.classList.contains('hidden')) {
      populateAreaSelect(searchFilter.value);
    }
  });
}
