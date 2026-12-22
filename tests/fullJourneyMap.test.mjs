import test from 'node:test';
import assert from 'node:assert/strict';
import {createFullJourneyMapController} from '../src/navigation/fullJourneyMap.js';
import {buildJourneyPreviewTimeline} from '../src/journeys/unifiedJourneyPlayback.js';

function setup(t,lang='vn'){
  const view=new EventTarget();
  view.TranslationManager={currentLang:lang};
  const doc={defaultView:view,createElement:()=>({
    ownerDocument:doc,children:[],attrs:{},hidden:false,
    setAttribute(key,value){this.attrs[key]=value;},
    getAttribute(key){return this.attrs[key];},
    addEventListener(){},
    append(...nodes){this.children.push(...nodes);},
    replaceChildren(){this.children=[];this.text='';},
    set textContent(value){this.children=[];this.text=value;},
    get textContent(){return this.text||this.children.map(node=>node.textContent).join('');},
  })};
  const shell=doc.createElement(),summary=doc.createElement(),steps=doc.createElement();
  shell.querySelector=id=>({'#full-journey-summary':summary,'#full-journey-steps':steps})[id];
  const source={setData(data){this.data=data;}};
  const map={getSource:()=>source,getLayer:()=>null,addLayer(){},removeSource(){}};
  const controller=createFullJourneyMapController({mapView:{Outdoor:{map}},shell});
  t.after(()=>controller.dispose());
  const [start,roadEnd,door,gate]=[106.7,106.99,106.99635,106.998].map(longitude=>({longitude,latitude:10.8}));
  const road={kind:'road',coordinates:[start,roadEnd],distanceMeters:40000,durationSeconds:3600,instructions:['Arrive']};
  const gap={kind:'gap',reason:'UNCONNECTED_HANDOFF',gapMeters:693.9,distanceMeters:0,durationSeconds:null,coordinates:[roadEnd,door]};
  const indoor={kind:'indoor',coordinates:[door,gate],distanceMeters:250,durationSeconds:180,instructions:['B25']};
  const journey={legs:[road,gap,indoor],gaps:[gap],connected:false,hasUnroutedGaps:true,
    totalDistanceMeters:40250,totalDurationSeconds:null,knownDurationSeconds:3780,hasUnknownDuration:true};
  return {controller,summary,steps,source,journey,view};
}

test('Notre Dame HCMC to B25 shows the handoff in the summary and between steps without a connector',t=>{
  const {controller,summary,steps,source,journey}=setup(t);
  controller.displayJourney(journey);
  assert.match(summary.textContent,/694 m/);
  assert.match(summary.textContent,/không tính/i);
  assert.match(summary.textContent,/1 giờ 3 phút.*40,3 km/);
  assert.deepEqual(steps.children.map(row=>row.attrs['data-journey-kind']),['road','gap','indoor']);
  const warning=steps.children[1];
  assert.equal(warning.hidden,false);
  assert.equal(warning.attrs.role,'note');
  assert.match(warning.textContent,/694 m/);
  assert.deepEqual(source.data.features.filter(f=>f.geometry.type==='LineString').map(f=>f.properties.kind),['road']);
});

test('mode totals follow preview, retain the warning and restore the routed subtotal',async t=>{
  const {controller,journey,summary,steps}=setup(t,'en');
  let timeline;
  controller.displayJourney(journey,{onPreview:({journey,mode})=>{timeline=buildJourneyPreviewTimeline(journey,{mode});}});
  await controller.setMode('indoor');
  await controller.preview();
  assert.match(summary.textContent,/Indoor.*3 min.*250 m/);
  assert.doesNotMatch(summary.textContent,/40\.3 km/);
  assert.match(summary.textContent,/694 m/);
  assert.deepEqual(timeline.entries.map(e=>e.kind),['indoor']);
  assert.equal(steps.children[1].attrs['data-journey-leg-index'],'2');
  await controller.setMode('road');
  assert.match(summary.textContent,/Outdoor.*1 h.*40 km/);
  await controller.setMode('all');
  await controller.preview();
  assert.match(summary.textContent,/Routed.*1 h 3 min.*40\.3 km/);
  assert.match(summary.textContent,/694 m.*preview/i);
  assert.deepEqual(timeline.entries.map(e=>e.kind),['road','gap','indoor']);
});

test('unknown handoff length stays unspecified and a connected reroute clears both notices',t=>{
  const {controller,journey,summary,steps}=setup(t,'en');
  delete journey.gaps[0].gapMeters;
  controller.displayJourney(journey);
  assert.match(summary.textContent,/unverified/i);
  assert.doesNotMatch(steps.children[1].textContent,/0 m/);
  controller.displayJourney({legs:[journey.legs[2]],connected:true,totalDistanceMeters:250,totalDurationSeconds:180});
  assert.doesNotMatch(summary.textContent,/unverified/i);
  assert.equal(steps.children.length,1);
});

test('language changes refresh both warnings and visibly label an estimated indoor time',async t=>{
  const {controller,journey,summary,steps,view}=setup(t);
  journey.hasEstimatedDuration=true;
  journey.legs[2].durationEstimated=true;
  controller.displayJourney(journey);
  await controller.setMode('indoor');
  for(const [lang,pattern] of [['zh',/尚未核实/],['ja',/未確認/],['ko',/확인되지/],['en',/Unverified/]]){
    view.TranslationManager.currentLang=lang;
    view.dispatchEvent(new Event('language-change'));
    assert.match(summary.children.find(node=>node.className==='journey-summary-gap').textContent,pattern);
    assert.match(steps.children[0].textContent,pattern);
  }
  assert.match(summary.textContent,/Indoor only.*Estimated.*3 min/);
});
