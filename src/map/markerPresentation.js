import {escapeMarkerHtml} from './aviationMarkerPolicy.js';
export function markerPresentation({name,icon,policy,sourceFloorId,ownershipKey,memberCount=1,checkinIsland='',showLabel=true,zoom=17}){
 const label=escapeMarkerHtml(policy.label||name),safeIcon=escapeMarkerHtml(icon||'/icon-category/AirportService/information.png');
 const zoomClass=zoom<17?'airport-poi-zoom-far':zoom<19?'airport-poi-zoom-medium':'airport-poi-zoom-near';
 return `<div class="airport-poi-marker ${zoomClass} ${policy.required?'airport-poi-required':''} ${policy.iconOnly?'airport-poi-icon-only':''} ${policy.raiseCounter||checkinIsland?'airport-poi-counter':''}" data-airport-key="${escapeMarkerHtml(ownershipKey||'')}" data-source-floor="${escapeMarkerHtml(sourceFloorId||'')}" data-member-count="${memberCount}" data-checkin-island="${escapeMarkerHtml(checkinIsland)}" role="button" tabindex="0" aria-label="${label}"${showLabel&&!policy.iconOnly?` title="${label}"`:''}>
  <span class="airport-poi-circle"><img src="${safeIcon}" alt="${label}" loading="lazy" onerror="this.hidden=true;this.parentElement.dataset.fallback='•'" /></span>
  ${showLabel&&!policy.iconOnly?`<span class="airport-poi-label">${label}</span>`:''}</div>`;
}
