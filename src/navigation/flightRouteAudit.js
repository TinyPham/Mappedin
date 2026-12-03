import {routeIntersectsZone} from './airportRouteValidator.js';

/** @typedef {{type: string, coordinates: readonly number[][][]|readonly number[][][][]}} ControlZoneGeometry */

const requiredRoles = {
  departure: {
    domestic:['domestic-security'],
    international:['emigration','international-security'],
  },
  arrival: {
    domestic:[],
    international:['immigration','arrival-customs'],
  },
};

// Binary-search the first point along a segment touching a configured region.
// A whole-segment boolean only tells us *whether* it touches; it cannot order
// two checkpoints crossed by the same long segment.
function firstContactFraction(a,b,zone) {
  if(!routeIntersectsZone([a,b],zone))return null;
  let low=0,high=1;
  for(let n=0;n<20;n++){
    const mid=(low+high)/2;
    const tip={latitude:a.latitude+(b.latitude-a.latitude)*mid,
      longitude:a.longitude+(b.longitude-a.longitude)*mid,
      floorId:a.floorId||a.floor?.id};
    if(routeIntersectsZone([a,tip],zone))high=mid;
    else low=mid;
  }
  return high;
}

/** Compare SDK path geometry with configured T1 control regions.
 *  Intersection alone cannot prove passage through an authorized checkpoint.
 * @param {{
 *   direction?: import('./fullJourneyRouting.js').JourneyDirection,
 *   trafficClass?: string|null,
 *   legs?: readonly {coordinates: readonly (import('./fullJourneyRouting.js').JourneyPoint & {floor?: {id: string}})[]}[],
 *   zones?: readonly {role?: string, floorId: string,
 *     geometry: ControlZoneGeometry|{geometry: ControlZoneGeometry}}[]
 * }} [options]
 */
export function auditFlightControlZoneVisits({direction,trafficClass,legs=[],zones=[]}={}) {
  const expectedRoles=requiredRoles[direction]?.[trafficClass] || [];
  const usable=Array.isArray(legs)&&legs.length>0&&legs.every(leg=>
    Array.isArray(leg?.coordinates)&&leg.coordinates.length>=2);
  if (!usable) return {usable:false,expectedRoles,observedRoles:[],missingRoles:[...expectedRoles],
    inExpectedOrder:false,operationallyVerified:false};
  /** @type {Map<string, number>} */
  const observedByRole=new Map();
  let cursor=0;
  for(const leg of legs) {
    const path=leg.coordinates;
    for(let i=0;i<path.length-1;i++) {
      for(const zone of zones) {
        if(!zone.role) continue;
        const first=firstContactFraction(path[i],path[i+1],zone);
        if(first===null) continue;
        const firstIndex=cursor+i+first;
        if(!observedByRole.has(zone.role) || firstIndex<observedByRole.get(zone.role)) {
          observedByRole.set(zone.role,firstIndex);
        }
      }
    }
    cursor+=path.length;
  }
  const observedRoles=[...observedByRole].sort((a,b)=>a[1]-b[1]).map(([role])=>role);
  const missingRoles=expectedRoles.filter(role=>!observedRoles.includes(role));
  const indices=expectedRoles.map(role=>observedRoles.indexOf(role));
  const inExpectedOrder=missingRoles.length===0 && indices.every((index,i)=>i===0||index>indices[i-1]);
  return {usable:true,expectedRoles,observedRoles,missingRoles,inExpectedOrder,operationallyVerified:false};
}
