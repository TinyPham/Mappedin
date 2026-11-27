import type {Express} from 'express';
import {getFlights,getFlightNavigationTargets} from './flightRepository';
import {buildAcisFlightQuery} from './acisFlightAdapter';

export function parseAcvSearch(body:any) {
 const arrDep=body?.type==='arrival'?'A':body?.type==='departure'?'D':null;
 if(!arrDep)throw new Error('type must be arrival or departure');
 const station=arrDep==='A'?body.arrivalStation:body.departureStation;
 if(station!=='LTH')throw new Error('This ACISPLTH feed supports LTH only; SGN/HAN are separate airport sources');
 buildAcisFlightQuery({date:body.flightDate,arrDep,base:'LTH'});
 const pageIndex=body.pageIndex??body.page??1,pageSize=body.pageSize??100;
 if(!Number.isSafeInteger(pageIndex)||pageIndex<1||!Number.isSafeInteger(pageSize)||pageSize<1||pageSize>1000||!Number.isSafeInteger(pageIndex*pageSize))throw new Error('Invalid page/pageSize');
 const lang=body.langCode??body.lang??'vi';
 if(lang!=='vi'&&lang!=='en')throw new Error('lang/langCode must be vi or en');
 return {date:body.flightDate as string,arrDep:arrDep as 'A'|'D',search:typeof body.flightNo==='string'?body.flightNo:null,pageIndex,pageSize,terminal:typeof body.terminal==='string'?body.terminal.trim()||null:null,lang};
}
const labels:Record<string,string>={SCHEDULED:'Theo kế hoạch',LANDED:'Đã hạ cánh',DELAYED:'Chậm chuyến',CANCELLED:'Hủy chuyến',BAGGAGE_LOADING:'Đang trả hành lý',BAGGAGE_DONE:'Đã trả hết hành lý',CHECKIN_OPEN:'Mời hành khách làm thủ tục',CLOSED:'Đóng cửa',BOARDING:'Hành khách lên tàu bay',LAST_CALL:'Hành khách cuối lên tàu bay',DEPARTED:'Đã cất cánh'};
const englishLabels:Record<string,string>={SCHEDULED:'Scheduled',LANDED:'Landed',DELAYED:'Delayed',CANCELLED:'Cancelled',BAGGAGE_LOADING:'Baggage delivery',BAGGAGE_DONE:'Baggage delivery completed',CHECKIN_OPEN:'Check-in open',CLOSED:'Closed',BOARDING:'Boarding',LAST_CALL:'Last call',DEPARTED:'Departed'};
export function serializeAcvFlight(flight:any,lang='vi') {
 const arrival=flight.ArrDep==='A';
 const time=flight.ScheduledTime?.slice(0,5)??null;
 const stamp=flight.ScheduledDateTime?flight.ScheduledDateTime+'+07:00':null;
 const sourceLabel=lang==='en'?flight.PassengerStatusTextEn:flight.PassengerStatusText;
 // ACIS dictionary text is authoritative, including its absence. The enum is
 // retained for compatibility/navigation and cannot fill a missing FIDS label.
 const statusLabel=flight.Source==='ACISPLTH'
  ? (typeof sourceLabel==='string'?sourceLabel.trim()||null:null)
  : sourceLabel??(lang==='en'?englishLabels:labels)[flight.Status]??null;
 return {flightId:flight.FlightId,soHieuChuyenBay:flight.FlightNo,route:flight.Route,
  gioKhoiHanh:arrival?null:time,gioHaCanh:arrival?time:null,
  nhaGa:flight.Terminal??null,nhaGaDi:arrival?null:flight.Terminal??null,nhaGaDen:arrival?flight.Terminal??null:null,
  gate:flight.OperationalGateCode??(flight.Gate==null?null:String(flight.Gate)),belt:flight.OperationalBeltCode??(flight.Belt==null?null:String(flight.Belt)),
  hangBay:flight.Airline??null,trangThai:statusLabel,
  orderSOBT_Time:arrival?null:stamp,orderSIBT_Time:arrival?stamp:null,
  source:'ACISPLTH',isLive:false,base:'LTH'};
}
export function registerAcisFlightRoutes(app:Express) {
 app.get('/api/acisplth/flights/:id',async(req,res)=>{
  const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<=0)return res.status(400).json({error:'Invalid flight id'});
  try{const data=await getFlightNavigationTargets(id,{source:'acisplth'});return data.flight?res.json(data.flight):res.status(404).json({error:'Flight not found'});}
  catch(e){console.error('[ACISPLTH] detail read failed',e);return res.status(503).json({code:'FLIGHT_DATA_UNAVAILABLE',error:'ACISPLTH unavailable'});}
 });
 app.get('/api/acisplth/flights',async(req,res)=>{
  let date:string,arrDep:'A'|'D'|null;
  try{date=String(req.query.date||'');arrDep=req.query.arrDep?String(req.query.arrDep) as 'A'|'D':null;buildAcisFlightQuery({date,arrDep,base:'LTH'});}catch(e:any){return res.status(400).json({code:'INVALID_FLIGHT_QUERY',error:e.message});}
  try{return res.json(await getFlights({date,arrDep,search:typeof req.query.search==='string'?req.query.search:null,source:'acisplth'}));}
  catch(e){console.error('[ACISPLTH] read failed',e);return res.status(503).json({code:'FLIGHT_DATA_UNAVAILABLE',error:'ACISPLTH unavailable'});}
 });
 app.get('/api/acisplth/flights/:id/navigation-targets',async(req,res)=>{
  const id=Number(req.params.id);if(!Number.isSafeInteger(id)||id<=0)return res.status(400).json({error:'Invalid flight id'});
  try{const data=await getFlightNavigationTargets(id,{source:'acisplth'});return data.flight?res.json(data):res.status(404).json({error:'Flight not found'});}
  catch(e){console.error('[ACISPLTH] navigation read failed',e);return res.status(503).json({code:'FLIGHT_DATA_UNAVAILABLE',error:'ACISPLTH unavailable'});}
 });
 // Matches the fixed ACV search contract. This is not an arbitrary URL proxy.
 app.post('/api/flights/search',async(req,res)=>{
  let params:ReturnType<typeof parseAcvSearch>;
  try{params=parseAcvSearch(req.body);}catch(e:any){return res.status(400).json({success:false,statusCode:400,error:e.message});}
  try{
   const flights=await getFlights({...params,source:'acisplth'});
   const filtered=params.terminal?flights.filter((f:any)=>f.Terminal===params.terminal):flights;
   const start=(params.pageIndex-1)*params.pageSize;
   return res.json({success:true,statusCode:200,data:filtered.slice(start,start+params.pageSize).map(f=>serializeAcvFlight(f,params.lang)),
    meta:{base:'LTH',source:'ACISPLTH',isLive:false,timeZone:'Asia/Ho_Chi_Minh',total:filtered.length,pageIndex:params.pageIndex,pageSize:params.pageSize}});
  }catch(e){console.error('[ACISPLTH] ACV search read failed',e);return res.status(503).json({success:false,statusCode:503,error:'ACISPLTH unavailable'});}
 });
}

