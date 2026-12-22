import {formatRouteMetrics, loadingMetrics} from '../navigation/searchRouteMetrics.js';

// Only evaluate visible rows. New queries and selections cancel the previous queue.
export function attachRouteEstimates(container, nodes, calculate, lang, cache = new Map()) {
  const controller = new AbortController();
  const {signal} = controller;
  const pending = new Set();
  const candidates = new Map();
  let running = false;
  async function drain() {
    if (running) return;
    running = true;
    while (!signal.aborted && pending.size) {
      const field = pending.values().next().value;
      pending.delete(field);
      if (!field.isConnected || !field.getClientRects().length) continue;
      observer.unobserve(field);
      let result;
      try {
        result = await calculate(candidates.get(field), signal);
      } catch { /* A failed route must not invalidate the other suggestions. */ }
      if (signal.aborted || !field.isConnected) break;
      if (result) cache.set(candidates.get(field), result);
      field.textContent = formatRouteMetrics(result?.metres, result?.seconds, lang);
      if (!result) field.classList.add('unavailable');
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    running = false;
  }
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (entry.isIntersecting) pending.add(entry.target);
      else pending.delete(entry.target);
    }
    void drain();
  }, {root:container, rootMargin:'80px 0px'});
  container.querySelectorAll('.journey-search-text').forEach((row,i) => {
    const field = document.createElement('small');
    field.className = 'journey-search-metrics';
    row.append(field);
    const cached = cache.get(nodes[i]);
    if (cached) {
      field.textContent = formatRouteMetrics(cached.metres, cached.seconds, lang);
      return;
    }
    field.textContent = loadingMetrics(lang);
    candidates.set(field, nodes[i]);
    observer.observe(field);
  });
  const visibility = new MutationObserver(() => {
    if (!container.getClientRects().length || !container.querySelector('.journey-search-metrics')) cancel();
  });
  function cancel() {
    controller.abort();
    observer.disconnect();
    visibility.disconnect();
    pending.clear();
  }
  visibility.observe(container,{attributes:true,attributeFilter:['style'],childList:true});
  return cancel;
}
