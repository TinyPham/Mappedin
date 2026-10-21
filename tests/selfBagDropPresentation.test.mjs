import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import clipping from 'polygon-clipping';
import * as presentation from '../src/map/selfBagDropPresentation.js';

const fontData = JSON.parse(fs.readFileSync(new URL('../Model3D/flb/font/helvetiker_bold.typeface.json', import.meta.url)));
const floorId = 'm_1523f7dcde647c40';
// Actual A1 footprint; the source has no Enterprise textArea.
const footprint = {type:'Polygon',coordinates:[[
  [107.03930172904569,10.77202102942067], [107.0393154573704,10.772008521208392],
  [107.03933740888495,10.77203177235153], [107.0393234222734,10.772044006989404],
  [107.03930172904569,10.77202102942067]
]]};
const mvf = () => ({space:{[floorId]:{type:'FeatureCollection',features:[
  {type:'Feature',properties:{id:'s_a1'},geometry:structuredClone(footprint)},
  {type:'Feature',properties:{id:'s_a5'},geometry:structuredClone(footprint)}
]}},'styles.json':{Rooms:{altitude:0,height:.1,polygons:['s_a1','s_a5']}}});
const locations = {s_a1:{MappedinID:'s_a1',SubCategoryID:7951},s_a5:{MappedinID:'s_a5',SubCategoryID:88}};

test('Self Bag Drop matches the blue map controls and is classified independently of the display language', () => {
  assert.equal(presentation.SELF_BAG_DROP_AREA_COLOR, '#214CA6');
  assert.equal(presentation.isSelfBagDropLocation({subCategoryId:'7951'}),true);
  assert.equal(presentation.isSelfBagDropLocation({SubCategoryID:88}),false);
});

test('bold lettering fills the actual footprint without Enterprise Text3D', () => {
  const source=mvf(), before=structuredClone(source);
  assert.equal(typeof presentation.prepareSelfBagDropLettering,'function');
  const plan=presentation.prepareSelfBagDropLettering(source,locations,fontData);
  assert.deepEqual(source,before,'navigation geometry is never modified');
  assert.equal(plan.length,1,'ordinary counters do not receive lettering');
  const surface=plan[0];
  assert.equal(surface.text,'Self Bag Drop');
  assert.deepEqual([...new Set(surface.geometry.features.map(f=>f.properties.word))],['Self','Bag','Drop']);
  assert.equal(surface.floorId,floorId);
  assert.ok(surface.geometry.features.length>=11);
  for(const feature of surface.geometry.features){
    assert.equal(clipping.difference(feature.geometry.coordinates,footprint.coordinates).length,0,'letters stay inside the counter');
  }
  assert.ok(Math.abs(surface.coverage.width/.86-2/3)<1e-12,'letter width is two thirds of the previous size');
  assert.ok(Math.abs(surface.coverage.height/.84-2/3)<1e-12,'letter height is two thirds of the previous size');
});

test('raised white letters attach to the active floor, refresh without duplicates, and do not intercept clicks', () => {
  assert.equal(typeof presentation.prepareSelfBagDropLettering,'function');
  const plan=presentation.prepareSelfBagDropLettering(mvf(),locations,fontData);
  const adds=[],removed=[],listeners={};
  const view={currentFloor:{id:'overview'},on:(name,fn)=>listeners[name]=fn,off:()=>{},
    getState:()=>({altitude:.2,height:.15}),
    Text3D:{label(){throw new Error('Enterprise-only API must not be used');}},
    Shapes:{add(geometry,style,floor){const shape={id:'letters-'+adds.length};adds.push({geometry,style,floor,shape});return shape;},remove:shape=>removed.push(shape)}
  };
  const controller=presentation.installSelfBagDropTextLabels({mapView:view,mapData:{getById:()=>({id:'s_a1'})},plan});
  assert.equal(adds.length,0);
  view.currentFloor={id:floorId};listeners['floor-change']();
  assert.equal(adds.length,1);
  assert.equal(adds[0].style.color,'#FFFFFF');
  assert.equal(adds[0].style.interactive,false);
  assert.ok(adds[0].style.altitude>.35,'letters are above the actual top surface');
  assert.ok(adds[0].style.height>0,'lettering has raised thickness');
  controller.refresh();assert.equal(adds.length,1);
  view.currentFloor={id:'other'};listeners['floor-change']();assert.equal(removed.length,1);
  view.currentFloor={id:floorId};listeners['floor-change']();assert.equal(adds.length,2);
  controller.dispose();assert.equal(removed.length,2);
});
