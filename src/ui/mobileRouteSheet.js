const labels = {
  vn:['Sửa lộ trình','Thu gọn','Xem bản đồ','Xem chỉ dẫn'],
  en:['Edit route','Collapse','Show map','Show steps'],
  zh:['编辑路线','收起','查看地图','查看路线'],
  ja:['経路を編集','閉じる','地図を表示','案内を表示'],
  ko:['경로 수정','접기','지도 보기','경로 보기']
};

export function setupMobileRouteSheet(doc, language) {
  const sidebar = doc.getElementById('main-sidebar-left');
  const sheet = doc.getElementById('directions-tab-content');
  const edit = doc.getElementById('mobile-route-edit');
  const toggle = doc.getElementById('mobile-sheet-toggle');
  // Keep the floor selector above the actual sheet, including compact mode.
  const floorWrapper = doc.getElementById('custom-floor-wrapper');
  if (floorWrapper) {
    const sheetSize = new ResizeObserver(() => {
      floorWrapper.style.setProperty('--route-sheet-height', sheet.offsetHeight + 'px');
    });
    sheetSize.observe(sheet, {box:'border-box'});
  }
  const update = () => {
    const copy = labels[language()] || labels.vn;
    const editing = sidebar.classList.contains('editing-route');
    const small = sidebar.dataset.sheet === 'small';
    edit.textContent = copy[editing ? 1 : 0];
    edit.setAttribute('aria-expanded', String(editing));
    toggle.textContent = copy[small ? 3 : 2];
    toggle.setAttribute('aria-expanded',String(!small));
  };
  const resize = size => {
    sidebar.dataset.sheet = size;
    sheet.scrollTop = 0;
    update();
  };
  edit.onclick = () => {
    sidebar.classList.toggle('editing-route');
    resize('normal');
  };
  let start, dragged = false;
  toggle.onclick = e => {
    if (!dragged || e.detail === 0) resize(sidebar.dataset.sheet === 'small' ? 'normal' : 'small');
  };
  toggle.onpointerdown = e => { dragged=false; start=e.clientY; toggle.setPointerCapture(e.pointerId); };
  toggle.onpointerup = e => {
    const dy=e.clientY-start;
    if (Math.abs(dy)<22) return;
    dragged = true;
    resize(dy<0 ? 'large' : 'small');
  };
  // Reset on route replacement, including a new indoor journey.
  const observer = new MutationObserver(()=>{
    sidebar.classList.remove('editing-route');
    resize('normal');
  });
  for(const id of ['full-journey-panel','wayfinding-summary-container']){
    observer.observe(doc.getElementById(id),{attributes:true,attributeFilter:['hidden','style']});
  }
  window.addEventListener('language-change',update);
  update();
}
