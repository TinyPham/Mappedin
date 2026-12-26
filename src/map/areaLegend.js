import labels from '../../backend/mapLegendLabels.json' with {type:'json'};

const languages=['vn','en','zh','ja','ko'];
const messages={
  title:['Chú thích bản đồ','Map legend','地图图例','地図の凡例','지도 범례'],
  hint:['Chọn một màu để làm nổi bật khu vực','Select a colour to highlight areas','选择颜色以突出显示区域','色を選択してエリアを強調','색상을 선택하여 구역 강조'],
  choose:['Chọn tầng để xem chú thích','Choose a floor to see its legend','选择楼层查看图例','階を選択してください','층을 선택하세요'],
  empty:['Tầng này chưa có chú thích','No legend for this floor','此楼层暂无图例','この階に凡例はありません','이 층에는 범례가 없습니다'],
  close:['Đóng','Close','关闭','閉じる','닫기'],
  zoom:['Xem gần','Zoom in','放大','拡大','확대'],
  clear:['Chọn màu khác','Other colours','选择其他颜色','別の色を選ぶ','다른 색상']
};

export const legendText=(key,lang)=>(messages[key]||labels[key])[Math.max(0,languages.indexOf(lang))];

export function legendGroup(obj,zone,selfDrop,road) {
  if (selfDrop) return 'bagDrop';
  if (/curbside/i.test(obj.name)) return 'curbside';
  if (road) return 'road';
  if (/hoàn thuế|tax refund/i.test(obj.name)) return 'refund';
  return zone;
}

export function legendRows(objects,floorId,describe,hidden,lang) {
  const rows=new Map();
  for (const obj of objects) {
    if ((obj.floor?.id||obj.floorId)!==floorId || !obj.name?.trim() ||
        !['space','area','object'].includes(obj.__type) || !obj.id) continue;
    const {group,color,name}=describe(obj);
    if (!labels[group] || hidden.includes(group) || !color) continue;
    const key=group+':'+color.toUpperCase();
    if (!rows.has(key)) rows.set(key,{key,group,color,label:legendText(group,lang),example:name,objects:[]});
    rows.get(key).objects.push(obj);
  }
  // Distinguish a custom colour from the other swatches in its group.
  const groups=new Set();
  for(const row of [...rows.values()].sort((a,b)=>b.objects.length-a.objects.length)){
    if(groups.has(row.group)&&row.example&&row.example!==row.label)row.label+=' · '+row.example;
    groups.add(row.group);
  }
  const order=Object.keys(labels);
  return [...rows.values()].sort((a,b)=>order.indexOf(a.group)-order.indexOf(b.group)||b.objects.length-a.objects.length);
}

// Keep overlays separate from route markers and the underlying colours.
export function highlightAreas(view,objects) {
  const features=[];
  for (const obj of objects) {
    const geometry=obj.geoJSON?.geometry;
    if (geometry && ['Polygon','MultiPolygon'].includes(geometry.type))
      features.push({type:'Feature',geometry,properties:{}});
  }
  if (!features.length) return;
  const shape=view.Shapes.add({type:'FeatureCollection',features},{
    color:'#ffae24',opacity:0.78,altitude:1.6,outline:true,outlineColor:'#9a4100',
    outlineWidth:2,interactive:false
  },view.currentFloor);
  if (shape) return ()=>view.Shapes.remove(shape);
}
