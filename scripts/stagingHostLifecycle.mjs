async function withDeadline(work, timeoutMs) {
  let timer;
  try {
    return await Promise.race([work,new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(new Error('Staging lifecycle deadline exceeded')),timeoutMs);
    })]);
  } finally {clearTimeout(timer);}
}

export function createStagingLifecycle({checkDependencies,readyTimeoutMs=2000,drainTimeoutMs=15000}) {
  let probe;
  let draining=false;
  let shutdown;

  async function ready() {
    if(draining) return false;
    // Keep one dependency probe in flight, even if the HTTP readiness window expires.
    probe??=Promise.resolve().then(checkDependencies).finally(()=>{probe=undefined;});
    try {await withDeadline(probe,readyTimeoutMs);return !draining;}
    catch {return false;}
  }

  function stop({stopHttp,stopWorker,closeDatabase}) {
    if(shutdown) return shutdown;
    draining=true;
    shutdown=withDeadline((async()=>{
      await Promise.all([stopHttp(),stopWorker()]);
      await closeDatabase();
    })(),drainTimeoutMs);
    return shutdown;
  }

  return {ready,stop};
}
