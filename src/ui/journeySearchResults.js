/**
 * Render provider/local search results using text nodes, never provider HTML.
 * @param {HTMLElement} container
 * @param {import("../navigation/journeyPlaceSearch.js").JourneySearchResult<
 *   import("./wayfindingSearchController.js").WayfindingSearchContext,
 *   import("../navigation/wayfindingSearchRules.js").WayfindingSearchResult,
 *   import("./wayfindingSearchController.js").OutdoorPlace>} result
 * @param {{
 *   getIndoorPresentation?: (node: import("../navigation/wayfindingSearchRules.js").WayfindingSearchResult["primaryObject"]) => {name: string, subtitle?: string},
 *   getIndoorIcon?: (node: import("../navigation/wayfindingSearchRules.js").WayfindingSearchResult["primaryObject"]) => string,
 *   onChoose?: (node: unknown, context: import("./wayfindingSearchController.js").WayfindingSearchContext) => void,
 *   onUseLocation?: () => void, locationState?: {enabled?: boolean, pending?: boolean},
 *   missingKey?: boolean, icon?: (name: string) => string,
 * }} options
 */
export function renderJourneySearchResults(container,result,{getIndoorPresentation,getIndoorIcon=()=>'',onChoose,onUseLocation,locationState={},missingKey=false,icon=()=>''}={}){
 const doc=container.ownerDocument;container.replaceChildren();container.style.display='block';
 container.setAttribute('aria-live','polite');
 const heading=text=>{const el=doc.createElement('div');el.className='journey-search-heading';el.textContent=text;container.append(el);};
 const note=text=>{const el=doc.createElement('p');el.className='journey-search-note';el.textContent=text;container.append(el);};
 if(onUseLocation){
  const gps=doc.createElement('button');gps.type='button';gps.className='journey-search-location';
  gps.setAttribute('aria-pressed',String(Boolean(locationState.enabled)));gps.setAttribute('aria-busy',String(Boolean(locationState.pending)));
  const symbol=doc.createElement('span');symbol.innerHTML=icon('locate');symbol.className='journey-location-icon';
  const label=doc.createElement('span');label.textContent='Dùng vị trí của tôi';
  const toggle=doc.createElement('span');toggle.className='journey-location-switch';toggle.setAttribute('aria-hidden','true');
  gps.append(symbol,label,toggle);gps.addEventListener('click',onUseLocation);container.append(gps);
 }
 function option(node,presentation,outdoor){
  const button=doc.createElement('button');button.type='button';button.className='journey-search-option';button.dataset.kind=outdoor?'outdoor':'indoor';
  const symbol=doc.createElement('span');symbol.className='journey-search-icon';symbol.innerHTML=icon(outdoor?'map-pin':'door-open');
  const categoryIcon=outdoor?'':getIndoorIcon(node);
  if(typeof categoryIcon==='string'&&/^\/?icon-category\/[a-zA-Z0-9_/-]+\.(png|svg|webp|jpg)$/i.test(categoryIcon)){
   const image=doc.createElement('img');image.setAttribute('src','/'+categoryIcon.replace(/^\//,''));image.setAttribute('alt','');image.setAttribute('loading','lazy');
   image.addEventListener('error',()=>{symbol.replaceChildren();symbol.innerHTML=icon('door-open');},{once:true});
   symbol.replaceChildren();symbol.append(image);
  }
  const field=doc.createElement('span');field.className='journey-search-text';
  const title=doc.createElement('span');title.className='journey-search-name';title.textContent=presentation.name;field.append(title);
  if(presentation.subtitle){const subtitle=doc.createElement('small');subtitle.className=outdoor?'journey-node-coordinate':'journey-node-floor';subtitle.textContent=presentation.subtitle;field.append(subtitle);}
  button.append(symbol,field);button.addEventListener('click',()=>onChoose(node,result.context));container.append(button);
 }
 if(result.indoor.length){heading('Trong nhà ga');for(const entry of result.indoor)option(entry.primaryObject||entry,getIndoorPresentation(entry.primaryObject||entry),false);}
 if(result.outdoor.length){heading('Ngoài nhà ga');for(const place of result.outdoor)option(place,{name:place.label||place.name,subtitle:`${place.latitude.toFixed(6)}, ${place.longitude.toFixed(6)}`},true);}
 if(result.pending)note('Đang tìm địa chỉ và địa danh ngoài nhà ga…');
 else if(result.error)note('Chưa tải được gợi ý ngoài nhà ga. Thử lại hoặc dùng tọa độ.');
 else if(result.query&&!result.indoor.length&&!result.outdoor.length)note(missingKey?'Chưa cấu hình tìm kiếm ngoài nhà ga; vẫn có thể chọn vị trí trong nhà ga hoặc nhập tọa độ.':'Không có địa điểm phù hợp. Thử thêm tên đường, phường hoặc quận.');
}
