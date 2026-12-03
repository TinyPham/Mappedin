import { Font } from 'three/addons/loaders/FontLoader.js';
import clipping from 'polygon-clipping';

/**
 * @typedef {{
 *   id: string,
 *   floorId: string,
 *   text: string,
 *   geometry: {
 *     type: 'FeatureCollection',
 *     features: Array<{
 *       type: 'Feature',
 *       properties: {word: string},
 *       geometry: {type: 'MultiPolygon', coordinates: import('polygon-clipping').MultiPolygon},
 *     }>,
 *   },
 *   fallbackTop: number,
 *   coverage: {width: number, height: number},
 * }} SelfBagDropLetteringSurface
 */

export const SELF_BAG_DROP_SUBCATEGORY_ID = 7951;
export const SELF_BAG_DROP_AREA_COLOR = '#214CA6';
const LETTERING_SCALE = 2 / 3;
export function isSelfBagDropLocation(location) {
  return Number(location?.subCategoryId ?? location?.SubCategoryID) === SELF_BAG_DROP_SUBCATEGORY_ID;
}

const METERS_PER_DEGREE = 111320;
const close = ring => {
  const result = ring.map(p => [...p]);
  if (result.length && (result[0][0] !== result.at(-1)[0] || result[0][1] !== result.at(-1)[1])) result.push([...result[0]]);
  return result;
};
const bounds = points => ({minX:Math.min(...points.map(p=>p.x)),maxX:Math.max(...points.map(p=>p.x)),minY:Math.min(...points.map(p=>p.y)),maxY:Math.max(...points.map(p=>p.y))});

/** Use the existing bold vector font; no Enterprise Text3D or network font load. */
export function prepareSelfBagDropLettering(mvf, locations = {}, fontData) {
  const font = new Font(fontData);
  const words = ['Self','Bag','Drop'].map(word => {
    const glyphs = font.generateShapes(word,1).map(shape => shape.extractPoints(5));
    return {word,glyphs,bounds:bounds(glyphs.flatMap(g=>g.shape))};
  });
  const assigned = new Set(Object.entries(locations).filter(([,loc])=>isSelfBagDropLocation(loc))
    .map(([id,loc])=>loc.MappedinID||loc.mappedinId||id));
  const styles = Object.values(mvf?.['styles.json'] || {});
  /** @type {SelfBagDropLetteringSurface[]} */
  const plan = [];
  for (const [floorId,fc] of Object.entries(mvf?.space || {})) for (const feature of fc.features || []) {
    const id = feature.properties?.id;
    if (!assigned.has(id) || feature.geometry?.type !== 'Polygon') continue;
    const ring = feature.geometry.coordinates[0];
    if (ring.length < 4) continue;
    const origin = ring[0], longitudeScale = METERS_PER_DEGREE*Math.cos(origin[1]*Math.PI/180);
    const metric = ring.map(([lon,lat])=>({x:(lon-origin[0])*longitudeScale,y:(lat-origin[1])*METERS_PER_DEGREE}));
    let longest = {length:0,dx:0,dy:0};
    for (let i=1;i<metric.length;i++) {
      const dx=metric[i].x-metric[i-1].x,dy=metric[i].y-metric[i-1].y,length=Math.hypot(dx,dy);
      if (length>longest.length) longest={length,dx,dy};
    }
    if (!longest.length) continue;
    // Stack the three words along the long axis, with a consistent north-up sign.
    let y={x:longest.dx/longest.length,y:longest.dy/longest.length};
    if (y.y<0 || (Math.abs(y.y)<1e-6&&y.x<0)) y={x:-y.x,y:-y.y};
    const x={x:y.y,y:-y.x};
    const local=metric.map(p=>({x:p.x*x.x+p.y*x.y,y:p.x*y.x+p.y*y.y})),b=bounds(local);
    const width=b.maxX-b.minX,height=b.maxY-b.minY,cx=(b.minX+b.maxX)/2,cy=(b.minY+b.maxY)/2;
    const usedWidth=width*.86*LETTERING_SCALE,usedHeight=height*.84*LETTERING_SCALE,lineHeight=usedHeight/3;
    const toMap=(px,py)=>[origin[0]+(x.x*px+y.x*py)/longitudeScale,origin[1]+(x.y*px+y.y*py)/METERS_PER_DEGREE];
    /** @type {SelfBagDropLetteringSurface['geometry']['features']} */
    const features=[];
    words.forEach(({word,glyphs,bounds:g},row)=>{
      const sx=usedWidth/(g.maxX-g.minX),sy=lineHeight*.82/(g.maxY-g.minY);
      const lineCenter=cy+usedHeight/2-lineHeight*(row+.5);
      const transform=points=>close(points.map(p=>toMap(cx+(p.x-(g.minX+g.maxX)/2)*sx,lineCenter+(p.y-(g.minY+g.maxY)/2)*sy)));
      glyphs.forEach(glyph=>{
        const polygon=[transform(glyph.shape),...glyph.holes.map(transform)];
        // Clip at the true boundary, including irregular or newly drawn quays.
        const clipped=clipping.intersection([polygon],[feature.geometry.coordinates]);
        if (clipped.length) features.push({type:'Feature',properties:{word},geometry:{type:'MultiPolygon',coordinates:clipped}});
      });
    });
    const style=styles.filter(s=>s.polygons?.includes(id)).at(-1)||{};
    plan.push({id,floorId,text:'Self Bag Drop',geometry:{type:'FeatureCollection',features},
      fallbackTop:(Number(style.altitude)||0)+(Number(style.height)||0),coverage:{width:.86*LETTERING_SCALE,height:.84*LETTERING_SCALE}});
  }
  return plan;
}

/**
 * Raised white floor lettering, owned per floor and non-interactive.
 * @param {{
 *   mapView: Pick<import('@mappedin/mappedin-js').MapView, 'currentFloor' | 'Shapes' | 'getState' | 'on' | 'off'>,
 *   mapData: Pick<import('@mappedin/mappedin-js').MapData, 'getById'>,
 *   plan?: readonly SelfBagDropLetteringSurface[],
 * }} options
 */
export function installSelfBagDropTextLabels({mapView,mapData,plan=[]}) {
  const drawings=new Map();
  let disposed=false;
  const refresh=()=>{
    if (disposed) return;
    const floor=mapView.currentFloor;
    const desired=new Set(plan.filter(p=>p.floorId===floor?.id).map(p=>p.id));
    for (const [id,item] of drawings) if (!desired.has(id)) {mapView.Shapes.remove(item.shape);drawings.delete(id);}
    for (const surface of plan) {
      if (!desired.has(surface.id)) continue;
      let state;
      try {state=mapView.getState(mapData.getById('space',surface.id));} catch {}
      const top=Number.isFinite(state?.altitude)&&Number.isFinite(state?.height)?state.altitude+state.height:surface.fallbackTop;
      const existing=drawings.get(surface.id);
      if (existing?.top===top) continue;
      if (existing) {mapView.Shapes.remove(existing.shape);drawings.delete(surface.id);}
      const shape=mapView.Shapes.add(surface.geometry,{color:'#FFFFFF',hoverColor:'#FFFFFF',opacity:1,
        altitude:top+.045,height:.02,interactive:false},floor);
      if (shape) drawings.set(surface.id,{shape,top});
    }
  };
  mapView.on('floor-change',refresh);
  refresh();
  return {refresh,count:()=>drawings.size,dispose(){disposed=true;mapView.off?.('floor-change',refresh);for(const item of drawings.values())mapView.Shapes.remove(item.shape);drawings.clear();}};
}
