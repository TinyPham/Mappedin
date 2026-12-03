/** @typedef {{role: string, index: number}} LocationContext */
/** @typedef {{latitude: number, longitude: number, name: string, label: string}} GpsPlace */
/** @template Context @typedef {{enabled: boolean, pending: boolean, context: Context | null}} LocationToggleState */

/**
 * One explicitly requested GPS fix; cancellation also invalidates late callbacks.
 * @template {LocationContext} Context
 * @param {{
 *   geolocation?: Pick<Geolocation, 'getCurrentPosition'>,
 *   isLocked?: (context: Context) => boolean,
 *   onChoose?: (value: GpsPlace, context: Context) => void,
 *   onChange?: (state: LocationToggleState<Context>) => void,
 *   onStatus?: (message: string) => void,
 * }} options
 */
export function createJourneyLocationToggle({geolocation=globalThis.navigator?.geolocation,
 isLocked=()=>false,onChoose=()=>{},onChange=()=>{},onStatus=()=>{}}={}) {
 let epoch=0,enabled=false,pending=false;
 /** @type {Context | null} */
 let context=null;
 const same=(a,b)=>a?.role===b?.role&&a?.index===b?.index;
 const getState=()=>({enabled,pending,context:context?{...context}:null});
 const publish=()=>onChange(getState());
 function cancel(){epoch++;enabled=false;pending=false;context=null;publish();}
 /** @param {Context} next */
 function toggle(next){
  if(isLocked(next))return;
  if(enabled&&same(context,next)){cancel();onStatus('Đã tắt dùng vị trí của tôi.');return;}
  cancel();
  if(!geolocation){onStatus('Trình duyệt không hỗ trợ định vị. Bạn có thể nhập địa điểm.');return;}
  const token=++epoch;context={...next};enabled=true;pending=true;publish();onStatus('Đang lấy vị trí của bạn…');
  const fail=()=>{if(token!==epoch)return;cancel();onStatus('Không lấy được vị trí. Bạn có thể nhập tên địa điểm hoặc tọa độ.');};
  try{geolocation.getCurrentPosition(value=>{
   if(token!==epoch||!context||isLocked(context))return;
   const {latitude,longitude}=value.coords||{};
   if(!Number.isFinite(latitude)||!Number.isFinite(longitude)||Math.abs(latitude)>90||Math.abs(longitude)>180){fail();return;}
   pending=false;publish();onStatus('Đã lấy vị trí của bạn.');
   onChoose({latitude,longitude,name:'Vị trí của tôi',label:'Vị trí của tôi'},{...context});
  },fail,{timeout:7000,maximumAge:60000,enableHighAccuracy:true});}catch{fail();}
 }
 return Object.freeze({toggle,cancel,getState});
}
