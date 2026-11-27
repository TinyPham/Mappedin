/** Opening the admin map alone never implies an open editor. */
export function resolveMapAdminEntry(search = '') {
  const params = new URLSearchParams(search);
  const mappedinId = params.get('mappedinId') || params.get('id') || '';
  if (params.get('action') !== 'edit-location' || !/^[\w:.-]{1,100}$/.test(mappedinId)) {
    return { action: null, mappedinId: null };
  }
  return { action: 'edit-location', mappedinId };
}
