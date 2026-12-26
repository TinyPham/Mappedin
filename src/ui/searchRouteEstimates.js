import {compareRoutes, formatRouteMetrics, loadingMetrics, useFastEstimate} from '../navigation/searchRouteMetrics.js';

// Keep indoor and outdoor sections separate. Compute in small batches, then
// update each section without replacing any row handlers.
export function attachRouteEstimates(container, nodes, calculate, lang, cache = new Map(), query = '') {
  const controller = new AbortController();
  const {signal} = controller;
  let timer, idleUntil = 0, pressed = false;
  const groups = new Map();
  const compare = compareRoutes(query);
  const visible = () => container.isConnected && container.getClientRects().length;
  container.querySelectorAll('.journey-search-text').forEach((field,i) => {
    const button = field.closest('.journey-search-option');
    const row = button.closest('.place-option') || button;
    const kind = button.dataset.kind;
    if (!groups.has(kind)) groups.set(kind, []);
    const metric = document.createElement('small');
    metric.className = 'journey-search-metrics';
    field.append(metric);
    const node = nodes[i];
    const result = cache.get(node);
    metric.textContent = cache.has(node) ? formatRouteMetrics(result?.metres,result?.seconds,lang,result?.approximate) : loadingMetrics(lang);
    metric.classList.toggle('unavailable',result === null);
    groups.get(kind).push({row,metric,node,name:field.querySelector('.journey-search-name').textContent,result});
  });

  function cancel() {
    controller.abort();
    clearTimeout(timer);
    observer.disconnect();
  }
  const observer = new MutationObserver(() => {
    if (!visible() || !container.querySelector('.journey-search-metrics')) cancel();
  });
  observer.observe(container,{attributes:true,attributeFilter:['style'],childList:true});
  const pause = () => { idleUntil = performance.now()+400; };
  container.addEventListener('scroll',pause,{signal,passive:true});
  container.addEventListener('pointerdown',()=>{pressed=true;},{signal});
  for (const type of ['pointerup','pointercancel']) window.addEventListener(type,()=>{pressed=false;pause();},{signal});
  const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
  function reorder(rows) {
    if (signal.aborted || pressed || performance.now()<idleUntil ||
        document.body.classList.contains('place-preview-open') || !visible() || !rows[0].row.isConnected) return false;
    const sorted = rows.slice().sort(compare);
    const scroll = container.scrollTop;
    const focus = document.activeElement;
    let next = rows.end;
    for (const {row} of sorted.reverse()) {
      if (row.nextSibling !== next) container.insertBefore(row,next);
      next = row;
    }
    if (container.contains(focus) && document.activeElement !== focus) focus.focus({preventScroll:true});
    container.scrollTop = scroll;
    return true;
  }
  async function run(rows) {
    rows.end = rows.at(-1).row.nextSibling;
    if (rows.some(entry => entry.result !== undefined)) reorder(rows);
    let count = 0;
    let start = performance.now();
    for (const entry of rows) {
      if (signal.aborted || !visible() || !entry.row.isConnected) return;
      count++;
      if (entry.result !== undefined) continue;
      try {
        entry.result = await calculate(entry.node,signal,useFastEstimate(rows.length, query, entry.name));
      } catch { entry.result = null; }
      if (signal.aborted || !entry.row.isConnected) return;
      const {result,metric,node} = entry;
      cache.set(node,result ?? null);
      metric.textContent = formatRouteMetrics(result?.metres,result?.seconds,lang,result?.approximate);
      metric.classList.toggle('unavailable', !result);
      if (count === 2 || count === 5 || count % 10 === 0) reorder(rows);
      if (performance.now()-start > 14) {
        await delay(12);
        start = performance.now();
      }
    }
    while (!signal.aborted && visible() && rows[0].row.isConnected && !reorder(rows)) await delay(120);
  }
  timer = setTimeout(()=>{for (const rows of groups.values()) void run(rows);},140);
  return cancel;
}
