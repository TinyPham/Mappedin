import './placePreview.css';
import {floorIdOf} from '../navigation/wayfindingSearchRules.js';

const labels = {
  vn:['Xem trước vị trí','Quay lại kết quả'], en:['Preview location','Back to results'],
  zh:['预览位置','返回结果'], ja:['位置を確認','検索結果に戻る'], ko:['위치 미리보기','결과로 돌아가기']
};

export function createPlacePreview(view, getLang, getName) {
  const camera = view.Camera;
  let saved, active, marker, timer, queued, closeButton, observer;
  const strings = () => labels[getLang()] || labels.vn;

  // Serialize floor changes. A stale hover must never win over a later row or a click.
  function schedule(action) {
    queued = (queued || Promise.resolve()).then(action).catch(error => {
      console.warn('Location preview unavailable', error);
      if (active) stop();
    });
    return queued;
  }

  function clearPin() {
    document.getElementById('custom-floor-text')?.removeAttribute('data-preview');
    if (marker) {
      cancelAnimationFrame(marker.frame);
      marker.peers.disconnect();
      marker.label.remove();
    }
    marker = null;
    document.querySelectorAll('.place-peer').forEach(el => el.classList.remove('place-peer'));
  }

  function stop() {
    clearTimeout(timer);
    if (!active) return queued;
    active.row.classList.remove('place-previewing');
    active = null;
    observer?.disconnect();
    closeButton?.remove();
    document.body.classList.remove('place-preview-open');
    clearPin();
    return schedule(async () => {
      if (!saved || active) return;
      const {floor, pose} = saved;
      try {
        if (view.currentFloor.id !== floor) await view.setFloor(floor);
        camera.cancelAnimation();
        camera.set(pose);
      } finally { saved = null; }
    });
  }

  function show(row, obj, pinned) {
    stop();
    const floor = floorIdOf(obj);
    const point = obj.coordinate || obj.center || obj.anchor || obj.position;
    if (!floor || !point || !row.isConnected || !row.getClientRects().length) return;
    const request = active = {row, pinned};
    row.classList.add('place-previewing');
    // Async search responses may replace the row while a pinned preview is open.
    const owner = pinned ? row.closest('#search-results, #wayfinding-search-results') || row : row;
    observer = new MutationObserver(() => {
      if (!owner.isConnected || !owner.getClientRects().length) stop();
    });
    for (let el = row.parentElement; el && el !== document.body; el = el.parentElement) {
      observer.observe(el, {childList:true, attributes:true, attributeFilter:['style','hidden','class']});
    }
    if (pinned) {
      document.body.classList.add('place-preview-open');
      closeButton = document.createElement('button');
      closeButton.type = 'button';
      closeButton.className = 'place-preview-back';
      closeButton.textContent = '←  ' + strings()[1];
      closeButton.onclick = e => { e.stopPropagation(); stop(); row.querySelector('.place-eye')?.focus({preventScroll:true}); };
      document.body.append(closeButton);
      closeButton.focus({preventScroll:true});
    }
    schedule(async () => {
      if (active !== request) return;
      if (!saved) {
        const {center, zoomLevel, pitch, bearing} = camera;
        saved = {floor:view.currentFloor.id, pose:{center, zoomLevel, pitch, bearing}};
      }
      if (view.currentFloor.id !== floor) await view.setFloor(floor);
      if (active !== request) return;
      const name = getName(obj);
      const option = Array.from(document.querySelectorAll('#floor-selector option')).find(o => o.value === floor);
      document.getElementById('custom-floor-text')?.setAttribute('data-preview', option?.text || obj.floor?.name || '');
      const label = document.createElement('div');
      label.className = 'place-preview-pin';
      label.textContent = name;
      const left = pinned ? 0 : Math.min(innerWidth * .45, row.getBoundingClientRect().right + 24);
      camera.cancelAnimation();
      camera.focusOn(point, {duration:0, minZoomLevel:19, maxZoomLevel:19,
        padding:{top:60, bottom:0, left, right:0}});
      // Project independently of the SDK's marker collision and floor transitions.
      const project = () => {
        if (request !== active) return;
        // Floor elevation keeps changing after the final camera-change event.
        const {x, y} = view.getScreenCoordinateFromCoordinate(point);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          label.style.left = Math.round(x) + 'px';
          label.style.top = Math.round(y) + 'px';
        }
        marker.frame = requestAnimationFrame(project);
      };
      const dimPeers = () => {
        view.container.querySelectorAll('.airport-poi-marker:not(.place-peer)').forEach(el => {
          if (el.getAttribute('aria-label') === name) el.classList.add('place-peer');
        });
      };
      const peers = new MutationObserver(dimPeers);
      marker = {label, peers, frame:requestAnimationFrame(project)};
      view.container.append(label);
      peers.observe(view.container, {childList:true, subtree:true});
      dimPeers();
    });
  }

  function bind(item, obj) {
    if (!obj || !floorIdOf(obj) || !(obj.coordinate || obj.center || obj.anchor || obj.position)) return;
    const row = item.tagName === 'BUTTON' ? document.createElement('div') : item;
    if (row !== item) {
      row.className = 'place-option';
      item.replaceWith(row);
      row.append(item);
    }
    const eye = document.createElement('button');
    eye.type = 'button';
    eye.className = 'place-eye';
    eye.title = strings()[0];
    eye.setAttribute('aria-label', eye.title + ' · ' + getName(obj));
    eye.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M2 12Q12 -4 22 12Q12 28 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>';
    eye.onmousedown = e => e.preventDefault();
    eye.onclick = e => { e.stopPropagation(); show(row, obj, true); };
    if (row === item) row.lastElementChild.replaceWith(eye);
    else row.append(eye);
    row.addEventListener('pointerenter', e => {
      if (e.pointerType !== 'mouse' || active?.pinned || innerWidth < 768) return;
      clearTimeout(timer);
      timer = setTimeout(() => show(row, obj, false), 260);
    });
    row.addEventListener('pointerleave', () => {
      clearTimeout(timer);
      if (active?.row === row && !active.pinned) stop();
    });
    item.addEventListener('click', e => {
      if (!eye.contains(e.target)) stop();
    }, true);
  }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') stop(); });
  document.addEventListener('input', () => stop(), true);
  window.addEventListener('blur', () => stop());
  return {bind, stop, get pinned() { return Boolean(active?.pinned); }, get switching() { return Boolean(saved); }};
}
