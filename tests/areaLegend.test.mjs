import assert from 'node:assert/strict';
import test from 'node:test';
import {legendRows,legendText,legendGroup,highlightAreas} from '../src/map/areaLegend.js';
const item={__type:'space',id:'A',name:'A',floor:{id:'3F'},geoJSON:{geometry:{type:'Polygon'}}};
const points=[item,{...item,id:'B'},{...item,id:'C',floor:{id:'2F'}},{...item,id:'D',name:''},{...item,__type:'connection'}];
test('legend follows floor, effective fill, hidden groups and language',()=>{
  const describe=()=>({group:'dining',color:'#ffffff'});
  const rows=legendRows(points,'3F',describe,[],'en');
  assert.equal(rows.length,1);
  assert.equal(rows[0].objects.length,2);
  assert.equal(rows[0].label,'Food & drink');
  assert.equal(legendRows(points,'2F',describe,[],'vn')[0].objects.length,1);
  assert.deepEqual(legendRows(points,'3F',describe,['dining'],'vn'),[]);
  assert.deepEqual(legendRows(points,'GF',describe,[],'vn'),[]);
  const custom=legendRows(points,'3F',o=>({...describe(),name:o.id,color:o.id==='A'?'#123456':'#ffffff'}),[],'vn');
  assert.equal(custom.length,2);
  assert.notEqual(custom[0].label,custom[1].label);
});
test('special groups and localised titles',()=>{
  assert.equal(legendGroup({name:'Curbside'},'public',false,true),'curbside');
  assert.equal(legendGroup(item,'checkin',true,false),'bagDrop');
  assert.equal(legendGroup({name:'Quầy hoàn thuế'},'public',false,false),'refund');
  for(const lang of ['vn','en','zh','ja','ko'])assert.ok(legendText('title',lang));
});
test('highlight only adds and removes its own temporary layer',()=>{
  const shape={},floor={},events=[];
  const view={currentFloor:floor,Shapes:{
    add(data,opts,target){assert.equal(target,floor);assert.equal(opts.interactive,false);events.push(data.features.length);return shape},
    remove(target){events.push(target)}
  }};
  const clear=highlightAreas(view,[item,item]);
  clear();
  assert.deepEqual(events,[2,shape]);
});
