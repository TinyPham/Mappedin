import {transitAccessAreaById} from './transitAccessAreas.mjs';
import {frontageAreaById} from './frontageAreaMarkers.mjs';
import arrivalBusGates from '../config/arrivalBusGates.json' with {type:'json'};

// Dedicated catalogue: these arrival entrances never inherit the prominence of category 61.
export const arrivalBusAreaById = new Map(arrivalBusGates.areas.flatMap(area =>
 area.spaceIds.map(id => [id, area])));

// Category IDs are stable database identities; display language never determines priority.
const REQUIRED = new Set([60,61,62,63,86,87,88,92,95,96,98,101,104,124,125,126,127,128,129,130,131,132,133,135,136,137,138,139,167,176,177,178,208]);
const VERTICAL = new Set([60,62]);
// Hide only this redundant checkpoint pin; retain its map object for information and routing.
const HIDDEN_AREA_MARKER_IDS = new Set(['s_3fd83e4a0232f46d']);
export function escapeMarkerHtml(value){return String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}

/** @typedef {{gateNo?: number | string | null}} AviationMarkerGate */
/** @typedef {{subCategoryId?: number | string | null, SubCategoryID?: number | string | null}} AviationMarkerLocation */

/**
 * @param {{id?: string, type?: string}} [object]
 * @param {AviationMarkerLocation | null} [location]
 * @param {{
 *   zoom?: number,
 *   gate?: AviationMarkerGate | null,
 *   requiredCategoryIds?: readonly number[],
 *   requiredObjectIds?: readonly string[],
 * }} [options]
 */
export function getAviationMarkerPolicy(object={},location=null,{zoom=15,gate=null,requiredCategoryIds=[],requiredObjectIds=[]}={}) {
 const category=Number(location?.subCategoryId??location?.SubCategoryID);
 const vertical=VERTICAL.has(category)||['elevator','escalator','stairway','stairs'].includes(String(object.type||'').toLowerCase());
 const accessArea=transitAccessAreaById.has(object.id);
 const frontageArea=frontageAreaById.has(object.id);
 const arrivalBusArea=arrivalBusAreaById.get(object.id);
 const markerMinZoom=arrivalBusArea?.markerMinZoom ?? 0;
 const required=!arrivalBusArea&&!vertical&&(accessArea||frontageArea||Boolean(gate)||REQUIRED.has(category)||requiredCategoryIds.includes(category)||requiredObjectIds.includes(object.id));
 return {required,accessArea,frontageArea,arrivalBusArea:Boolean(arrivalBusArea),markerMinZoom,visible:zoom>=markerMinZoom,raiseCounter:[88,7950,7951].includes(category),rank:required?'always-visible':'low',occlude:!required,dynamicResize:vertical,iconSize:24,
  showLabel:!vertical,iconOnly:vertical,label:!arrivalBusArea&&gate?.gateNo!=null?`Gate ${Number(gate.gateNo)}`:null};
}
export function markerCoordinatesForFloor(object,currentFloorId,overviewFloorId){
 if(HIDDEN_AREA_MARKER_IDS.has(object?.id || object?.mappedinId || object?.MappedinID))return [];
 if(!currentFloorId||currentFloorId===overviewFloorId)return [];
 const points=object.coordinates?.length?object.coordinates:[object.coordinate||object.anchor||object.center||object.centroid];
 const seen=new Set();
 return points.filter(Boolean).map(c=>({...c,floorId:c.floorId||c.floor?.id||object.floorId||object.floor?.id})).filter(c=>Number.isFinite(c.latitude)&&Number.isFinite(c.longitude)&&c.floorId)
  .filter(c=>c.floorId===currentFloorId)
  .filter(c=>{const key=markerOwnershipKey(object.id,c);if(seen.has(key))return false;seen.add(key);return true;});
}
export function markerOwnershipKey(id,c){return `${id}:${c.floorId}:${c.sourceFloorId||c.floorId}:${Number(c.latitude).toFixed(7)}:${Number(c.longitude).toFixed(7)}`;}
