// Presentation flows from the July 2026 full-operation draft, §2.1–2.6.
// These describe an overview animation, never a verified passenger route.
const region=(role,level,caption,traffic)=>({role,level,caption,traffic});
const departure=traffic=>[
 region('departure-hall','3F','Sảnh đi · Tầng 3',traffic),
 region('checkin','3F',traffic==='domestic'?'Check-in A–B · Quốc nội':'Check-in C–J · Quốc tế',traffic),
 ...(traffic==='international'?[region('emigration','3F','Xuất cảnh',traffic)]:[]),
 region('security','3F',traffic==='domestic'?'An ninh quốc nội':'An ninh / Hải quan quốc tế',traffic),
 region('airside','2F','Xuống tầng 2 · Phòng chờ và các gate',traffic),
];
const arrival=(traffic,publicExit=true)=>[
 region('arrival-gallery','1F',traffic==='domestic'?'Hành lang đến · Quốc nội':'Hành lang đến · Quốc tế',traffic),
 ...(traffic==='international'?[region('health','1F','Kiểm dịch y tế',traffic),region('immigration','1F','Nhập cảnh',traffic)]:[]),
 region('baggage','1F','Nhận hành lý',traffic),
 ...(traffic==='international'?[region('customs','1F','Hải quan đến',traffic)]:[]),
 region('public','1F','Sảnh đến công cộng',traffic),
 ...(publicExit?[region('exit','GF','Nhà xe / Phương tiện công cộng',traffic)]:[]),
];
const ii=[region('arrival-gallery','1F','Hành lang đến quốc tế','international'),
 region('health','1F','Kiểm dịch y tế','international'),
 region('transfer','1F','Trung chuyển · An ninh / Hải quan','international'),
 region('airside','2F','Lên tầng 2 · Phòng chờ quốc tế','international')];

export function resolveAirportOverview(selection={}){
 const kind=selection.journeyKind,traffic=selection.trafficClass||'domestic';
 if(!['departure','arrival','transfer'].includes(kind))throw new Error('Luồng mô phỏng không hợp lệ');
 if(!['domestic','international'].includes(traffic))throw new Error('Loại chuyến không hợp lệ');
 let regions,title,targetTraffic=traffic;
 if(kind==='departure'){regions=departure(traffic);title=`Luồng đi · ${traffic==='domestic'?'Quốc nội':'Quốc tế'}`;}
 else if(kind==='arrival'){regions=arrival(traffic);title=`Luồng đến · ${traffic==='domestic'?'Quốc nội':'Quốc tế'}`;}
 else{
  const code=selection.transferKind||'II';
  if(!['II','DI','DD','ID'].includes(code))throw new Error('Loại nối chuyến không hợp lệ');
  const from=code[0]==='I'?'international':'domestic';targetTraffic=code[1]==='I'?'international':'domestic';
  title=`Transit · ${from==='domestic'?'Quốc nội':'Quốc tế'} → ${targetTraffic==='domestic'?'Quốc nội':'Quốc tế'}`;
  if(code==='II')regions=ii.map(r=>({...r}));
  else if(code==='ID'&&selection.variant==='dedicated'){
   regions=[...ii.map(r=>({...r})),region('dedicated-immigration','2F','Nhập cảnh · Lối nối chuyến miễn thị thực cánh Tây','domestic'),region('airside','2F','Phòng chờ quốc nội','domestic')];
   title+=' · Miễn thị thực';
  }else regions=[...arrival(from,false),...departure(targetTraffic)];
 }
 return {title,regions,targetTraffic,branchToGates:kind!=='arrival',profileId:'full-t1',source:'20260710 §2.1–2.6',illustrative:true,verifiedRealRoute:false};
}
