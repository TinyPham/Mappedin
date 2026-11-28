/** @param {URLSearchParams} params @param {boolean} publicDefault */
export function publicPortalContentEnabled(params, publicDefault) {
    const mode = params.get('portalContent');
    return mode === 'v3' || (mode === null && publicDefault);
}
