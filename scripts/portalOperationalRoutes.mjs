// Paths are relative to the /api middleware mount. Express accepts case and
// trailing-slash variations, so match those consistently before route dispatch.
export function operationalRouteAccess(method,path,body) {
  const route=path.toLowerCase().replace(/\/+$/,'');
  const fixture=/^\/admin\/v3\/(?:providers\/[^/]+\/(?:reconcile|rest-pull)|availability\/events|bookings\/[^/]+\/[^/]+\/fixture-outcome|partner-trial|engagement-fixtures)(?:\/|$)/;
  if(fixture.test(route)||/^\/partner\/v3(?:\/|$)/.test(route)||
      (route==='/admin/v3/providers'&&method==='POST'&&body?.value?.transport==='fixture'))return 'deny';
  if(/^\/v1(?:\/|$)/.test(route)) {
    if(!['GET','HEAD'].includes(method)||/^\/v1\/sites\/[^/]+\/channels\/[^/]+\/bookings(?:\/|$)/.test(route))return 'deny';
    return 'admin';
  }
  return 'standard';
}
