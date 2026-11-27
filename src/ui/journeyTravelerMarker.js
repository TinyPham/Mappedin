import {journeyIcon} from './journeyIcons.js';
const types={pedestrian:{icon:'walking',label:'Đi bộ'},motorcycle:{icon:'motorcycle',label:'Xe máy'},car:{icon:'car',label:'Ô tô'},airplane:{icon:'airplane',label:'Máy bay'}};
export const JOURNEY_TRAVELER_COLOR='#00CCAA';
const hex=color=>typeof color==='string'&&/^#[0-9a-f]{6}$/i.test(color)?color.toUpperCase():null;
export function resolveJourneyTravelerColor(locations={},areaColors={}){
 for(const [id,location] of Object.entries(locations)){
  if(!/checkin-area/i.test(location?.subCategoryIcon||location?.subCategoryIconPath||''))continue;
  const color=hex(areaColors[location.mappedinId||location.MappedinID||id]);if(color)return color;
 }
 return JOURNEY_TRAVELER_COLOR;
}
/** The contact point sits at the SDK coordinate; the glyph's feet/wheels meet it. */
export function journeyTravelerMarker(travelMode='pedestrian',{color=JOURNEY_TRAVELER_COLOR}={}){
 const mode=Object.hasOwn(types,travelMode)?travelMode:'pedestrian',type=types[mode];
 return `<span class="journey-preview-marker journey-traveler-${mode}" data-travel-mode="${mode}" style="--journey-traveler-color:${hex(color)||JOURNEY_TRAVELER_COLOR}" role="img" aria-label="${type.label}"><span class="journey-traveler-contact" aria-hidden="true"></span><span class="journey-traveler-heading" aria-hidden="true"><svg viewBox="0 0 16 16"><path d="M8 1 13 12 8 9 3 12Z"/></svg></span><span class="journey-traveler-glyph" aria-hidden="true">${journeyIcon(type.icon)}</span></span>`;
}
