const key='ltia:portal-v3:metrics';

export function hasMetricsConsent() {
  try {return localStorage.getItem(key)==='allow';}catch{return false;}
}
export function setMetricsConsent(enabled) {
  try {localStorage.setItem(key,enabled?'allow':'deny');}catch{ /* privacy mode stays disabled */ }
}

export function recordInteraction({site,channel,releaseId,kind,entityId=undefined}) {
  if(!releaseId||!hasMetricsConsent()||!globalThis.crypto?.randomUUID) return;
  const path=`/api/v1/sites/${encodeURIComponent(site)}/channels/${channel}/metrics`;
  void fetch(path,{method:'POST',credentials:'omit',cache:'no-store',keepalive:true,
    headers:{'Content-Type':'application/json'},body:JSON.stringify({id:crypto.randomUUID(),releaseId,kind,consent:true,entityId})}).catch(()=>{});
}
