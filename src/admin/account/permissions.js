export const permissionMatrix = Object.freeze({
  dashboard:['view'], kiosks:['view','create','edit'], locations:['view'],
  places:['view','create','edit'], categories:['view','edit'], floors:['view','edit'],
  assets:['view','create','edit','approve'], releases:['view','create','approve'],
  models:['view','create','edit','approve'], 'runtime-settings':['view','edit'],
  integrations:['view','create','edit'], approvals:['view','create','approve'],
  services:['view','create','edit','delete'], partners:['view','create','edit'],
  campaigns:['view','create','edit'], bookings:['view']
});
export function can(session, feature, ...actions) {
  if (!session?.authenticated || session.mustChangePassword || session.placeRestricted === true || !Object.hasOwn(permissionMatrix,feature)) return false;
  if (actions.some(action=>!permissionMatrix[feature].includes(action))) return false;
  if (session.role==='admin') return true;
  return session.role==='operator' && Array.isArray(session.permissions) &&
    ['view',...actions].every(action=>session.permissions.includes(feature+':'+action));
}
export function canManageAccounts(session) {
  return session?.role==='admin' && session.authMode==='database' && session.authenticated && !session.mustChangePassword && session.accountManagement !== false;
}
export const panelFeatures = Object.freeze({
  places:'places', partner:'partners', campaign:'campaigns', service:'services', bookings:'bookings',
  providers:'integrations', settings:'runtime-settings', release:'releases'
});
export function panelAllowed(session,panel) {
  if (Object.hasOwn(panelFeatures,panel)) return can(session,panelFeatures[panel]);
  if(panel==='metrics') return can(session,'dashboard');
  return ['trial','engagement'].includes(panel) && session?.authenticated && session.role==='admin' && !session.mustChangePassword;
}
export function normalizePermissions(values) {
  const chosen=new Set(values);
  return Object.entries(permissionMatrix).flatMap(([feature,actions])=>
    actions.filter(action=>chosen.has(feature+':'+action) &&
      (action==='view'||chosen.has(feature+':view'))).map(action=>feature+':'+action));
}
