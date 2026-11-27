import { MODEL_FILE_MAX_BYTES } from './modelFileCheck.js';

const states = { checked:'Đã kiểm tra định dạng', review:'Cần đối chiếu thêm', invalid:'Tệp có lỗi glTF',
  'external-resources':'Tệp tham chiếu tài nguyên ngoài' };
const errors = { MODEL_FILE_INVALID:'Tệp GLB hoặc glTF 2.0 không hợp lệ.', MODEL_FILE_SIZE:'Tệp phải có nội dung và tối đa 8 MiB.',
  MODEL_FILE_CHECK_FAILED:'Không hoàn tất được kiểm tra tệp trong trình duyệt.' };
const metricLabels = {bytes:'Dung lượng tệp (byte)',triangles:'Số tam giác',drawCalls:'Lượt vẽ ước tính',textureEdge:'Cạnh texture lớn nhất (px)'};

export function createModelFileCheckView() {
  const el = name => document.getElementById(`model-file-check-${name}`);
  const input = el('input');
  const run = el('run');
  let task = 0;
  let worker;
  let timeout;

  function stop() {
    task++;
    clearTimeout(timeout);
    worker?.terminate();
    worker = null;
    input.disabled = false;
    run.disabled = !input.files?.length;
  }

  function clear() {
    el('status').textContent = '';
    el('result').hidden = true;
    el('rows').replaceChildren();
  }

  function render({report,sha256}) {
    const body = el('rows');
    const add = (label,value) => {
      const row = body.insertRow();
      const key = document.createElement('th');
      key.scope = 'row';
      key.textContent = label;
      row.append(key);
      row.insertCell().textContent = value ?? 'Chưa xác minh';
    };
    el('status').textContent = states[report.status];
    add('Định dạng',report.format.toUpperCase());
    add('SHA-256',sha256);
    add('Tài nguyên',`${report.resources.buffers} buffer, ${report.resources.images} ảnh`);
    if (report.resources.externalReferenceCount) add('Tham chiếu ngoài',
      `${report.resources.externalReferenceCount} · ${report.resources.externalReferences.join(', ')}`);
    if (report.resources.codecExtensions.length) add('Codec cần xác nhận',report.resources.codecExtensions.join(', '));
    if (report.validation) {
      add('Khronos Validator',`${report.validation.errors} lỗi, ${report.validation.warnings} cảnh báo`);
      if (report.validation.codes.length) add('Mã kiểm tra',report.validation.codes.join(', '));
    }
    if (report.metrics) for (const [key,value] of Object.entries(report.metrics)) {
      const max = report.budget.limits[key];
      add(metricLabels[key],max && value !== null ? `${value} / ${max}` : value);
    }
    el('result').hidden = false;
  }

  input.addEventListener('change',() => { stop(); clear(); });
  run.addEventListener('click',async () => {
    const file = input.files?.[0];
    if (!file) return;
    clear();
    if (!file.size || file.size > MODEL_FILE_MAX_BYTES) {
      el('status').textContent = errors.MODEL_FILE_SIZE;
      return;
    }
    const current = ++task;
    input.disabled = true;
    run.disabled = true;
    el('status').textContent = 'Đang kiểm tra tệp…';
    const fail = message => {
      if (task !== current) return;
      el('status').textContent = message;
      stop();
    };
    try {
      const bytes = await file.arrayBuffer();
      if (task !== current) return;
      worker = new Worker(new URL('./modelFileCheck.worker.mjs',import.meta.url),{type:'module'});
      timeout = setTimeout(() => fail('Quá thời gian kiểm tra tệp.'),15000);
      worker.onmessage = ({data}) => {
        if (task !== current) return;
        if (data.error) fail(errors[data.error] ?? errors.MODEL_FILE_CHECK_FAILED);
        else {
          render(data);
          stop();
        }
      };
      worker.onerror = () => fail(errors.MODEL_FILE_CHECK_FAILED);
      worker.postMessage(bytes,[bytes]);
    } catch { fail(errors.MODEL_FILE_CHECK_FAILED); }
  });
  return {invalidate() { input.value = ''; stop(); clear(); }};
}
