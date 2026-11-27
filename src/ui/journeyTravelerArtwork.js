// Vehicle paths approved in the traveler design review.
// Geometry is kept in docs/navigation/approved-traveler-vehicles.svg as a
// design snapshot. Only the person articulates; car and scooter stay unchanged.
export const APPROVED_VEHICLE_ART = {
  "car": "<path d=\"M-17-37Q-17-44-10-44H10Q17-44 17-37L22 27Q23 40 15 41H-15Q-23 40-22 27Z\" fill=\"var(--td-teal)\" stroke=\"var(--td-paper)\" stroke-width=\"3\"/>\n  <path d=\"M-14-17-11-28H11L14-17Z\" fill=\"var(--td-glass)\"/><rect x=\"-12\" y=\"-9\" width=\"24\" height=\"27\" rx=\"6\" fill=\"var(--td-paper)\" opacity=\".82\"/>\n  <path d=\"M-13 23H13L11 32H-11Z\" fill=\"var(--td-glass)\"/><path d=\"M-11-35H-5M5-35H11\" stroke=\"var(--td-paper)\" stroke-width=\"3\" stroke-linecap=\"round\"/>",
  "motorcycle": "<rect x=\"-5\" y=\"-44\" width=\"10\" height=\"22\" rx=\"5\" fill=\"var(--td-glass)\"/><rect x=\"-6\" y=\"23\" width=\"12\" height=\"23\" rx=\"5\" fill=\"var(--td-glass)\"/>\n  <path d=\"M-12-24Q-22-4-12 20L-9 33H9L12 20Q22-4 12-24Z\" fill=\"var(--td-teal)\" stroke=\"var(--td-paper)\" stroke-width=\"3\"/>\n  <path d=\"M-27-22H27\" stroke=\"var(--td-glass)\" stroke-width=\"6\" stroke-linecap=\"round\"/><rect x=\"-8\" y=\"4\" width=\"16\" height=\"22\" rx=\"7\" fill=\"var(--td-glass)\"/><circle cy=\"-10\" r=\"9\" fill=\"var(--td-paper)\"/>"
};

// Geographic flight simulation only; existing approved road artwork is unchanged.
const AIRPLANE_ART = '<path d="M0-48C-4-48-5-42-5-34V-13L-39 10V18L-5 7V31L-17 40V46L0 40L17 46V40L5 31V7L39 18V10L5-13V-34C5-42 4-48 0-48Z" fill="var(--td-teal)" stroke="var(--td-paper)" stroke-width="3" stroke-linejoin="round"/><path d="M-3-31H3L4-23H-4Z" fill="var(--td-glass)"/>';

export function journeyWalkPose(cycles=0,heading=0){
  cycles=((Number.isFinite(cycles)?cycles:0)%1+1)%1;
  const angle=(Number.isFinite(heading)?heading:0)*Math.PI/180;
  const f={x:Math.sin(angle),y:-Math.cos(angle)},r={x:Math.cos(angle),y:Math.sin(angle)};
  const bob=.6*Math.cos(cycles*4*Math.PI),hipZ=30.5+bob;
  const project=(x,y,z)=>({x:x*r.x+y*f.x,y:x*r.y+y*f.y-z});
  const legs=[-1,1].map(sign=>{
    const t=(cycles+(sign>0?.5:0))%1,u=Math.max(0,(t-.6)/.4);
    const forward=t<.6?10-20*t/.6:-10+20*u*u*(3-2*u);
    const lift=t<.6?0:5*Math.sin(Math.PI*u);
    const d=Math.hypot(forward,hipZ-lift),bend=Math.sqrt(Math.max(0,17*17-d*d/4));
    return {side:sign<0?'left':'right',sign,planted:t<.6,forward,lift,
      hip:project(sign*4,0,hipZ),
      knee:project(sign*4,forward/2+bend*(hipZ-lift)/d,(hipZ+lift)/2+bend*forward/d),
      ankle:project(sign*4,forward,lift),toe:project(sign*4,forward+4,lift+.4)};
  });
  const arms=[-1,1].map(sign=>{
    const swing=-5*Math.sin(cycles*2*Math.PI+(sign>0?Math.PI:0));
    return {sign,points:[project(sign*8,0,48+bob),project(sign*11,swing*.5,39+bob),project(sign*10,swing,30+bob)]};
  });
  return {cycles,stride:20/.6,bob,width:10+9*Math.abs(Math.cos(angle)),head:project(0,0,61+bob),
    nose:project(0,6,60+bob),legs,arms,order:[-1,1].sort((a,b)=>a*r.y-b*r.y)};
}

const number=value=>Number(value.toFixed(3));
const point=p=>`${number(p.x)},${number(p.y)}`;
function walkerMarkup(cycles,heading){
  const pose=journeyWalkPose(cycles,heading),{bob,width:w}=pose;
  const limb=(points,width=6,color='var(--td-teal)')=>{
    const path='M'+points.map(point).join(' L');
    return `<path d="${path}" stroke="var(--td-paper)" stroke-width="${width+2}" fill="none" stroke-linecap="round" stroke-linejoin="round"/><path d="${path}" stroke="${color}" stroke-width="${width}" fill="none" stroke-linecap="round" stroke-linejoin="round"/>`;
  };
  const leg=sign=>{
    const l=pose.legs.find(leg=>leg.sign===sign),color=sign<0?'var(--journey-walker-shade)':'var(--td-teal)';
    return `<g data-leg="${l.side}" data-contact="${l.planted}" data-foot-forward="${number(l.forward)}" data-foot-lift="${number(l.lift)}">${limb([l.hip,l.knee,l.ankle],6,color)}${limb([l.ankle,l.toe],6,'var(--journey-walker-shade)')}</g>`;
  };
  const arm=sign=>limb(pose.arms.find(arm=>arm.sign===sign).points,5,
    sign<0?'var(--journey-walker-shade)':'var(--td-teal)');
  return `<g class="journey-upright-person"><ellipse cx="0" cy="2" rx="13" ry="4" fill="var(--journey-walker-shade)" opacity=".12"/>
    ${pose.order.map(leg).join('')}${arm(pose.order[0])}
    <path d="M${-w/2},${-50-bob}Q0,${-55-bob} ${w/2},${-50-bob}L${w*.36},${-30-bob}Q0,${-27-bob} ${-w*.36},${-30-bob}Z" fill="var(--td-teal)" stroke="var(--td-paper)" stroke-width="1.4"/>
    ${arm(pose.order[1])}<circle cx="${number(pose.head.x)}" cy="${number(pose.head.y)}" r="8.4" fill="var(--td-teal)" stroke="var(--td-paper)" stroke-width="1.6"/>
    <circle cx="${number(pose.nose.x)}" cy="${number(pose.nose.y)}" r="2.1" fill="var(--journey-walker-shade)"/>
  </g>`;
}

/** 256px overlay, with its ground contact at the SVG origin. No network assets. */
export function renderApprovedJourneyTraveler({mode='pedestrian',heading=0,cycles=0,color='#00CCAA'}={}){
  mode=mode==='airplane'||Object.hasOwn(APPROVED_VEHICLE_ART,mode)?mode:'pedestrian';
  heading=Number.isFinite(heading)?heading:0;
  color=typeof color==='string'&&/^#[0-9a-f]{6}$/i.test(color)?color:'#00CCAA';
  const label={pedestrian:'Đi bộ',motorcycle:'Xe máy',car:'Ô tô',airplane:'Máy bay'}[mode];
  const distance=mode==='pedestrian'?90:60;
  const body=mode==='pedestrian'?walkerMarkup(cycles,heading):
    `<g class="journey-approved-vehicle" transform="rotate(${heading}) scale(.64)">${mode==='airplane'?AIRPLANE_ART:APPROVED_VEHICLE_ART[mode]}</g>`;
  return `<svg class="journey-approved-traveler" data-renderer="approved-2.5d" data-travel-mode="${mode}" viewBox="-128 -128 256 256" width="256" height="256" overflow="visible" role="img" aria-label="${label}" style="--td-teal:${color};--td-glass:#163c49;--td-paper:#fff;--journey-walker-shade:#007f75;pointer-events:none">
    <circle class="journey-traveler-contact" cx="0" cy="0" r="3" fill="var(--td-teal)" stroke="var(--td-paper)" stroke-width="1.5"/>
    ${body}<g class="journey-traveler-guide" transform="rotate(${heading})"><path d="M0-16 14 12 0 5-14 12Z" transform="translate(0 ${-distance})" fill="var(--td-teal)" stroke="var(--td-paper)" stroke-width="2.5" stroke-linejoin="round"/></g>
  </svg>`;
}
