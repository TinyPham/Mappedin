import {getDbConnection,sql} from '../db';
import {measureDbRead} from '../dbDiagnostics';
import {acisSqlNamespace,buildAcisFlightQuery,mapAcisFlightRow} from './acisFlightAdapter';
import {mapAppSettings} from '../config/mapAppSettings';

export function selectFlightSource(value = mapAppSettings.flights?.source ?? (process.env.FLIGHT_DATA_SOURCE || 'acisplth')): 'legacy'|'acisplth'|'remote' {
  if(value !== 'legacy' && value !== 'acisplth' && value !== 'remote') throw new Error('FLIGHT_DATA_SOURCE must be legacy, acisplth or remote');
  return value;
}
export function vietnamFlightDate() {
  return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Ho_Chi_Minh',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
}
export async function readAcisFlights(params:{date?:string|null;arrDep?:string|null;search?:string|null}) {
  const plan=buildAcisFlightQuery({date:params.date || vietnamFlightDate(),arrDep:params.arrDep as 'A'|'D'|null,base:'LTH',...mapAppSettings.flights?.acis});
  const db=await getDbConnection();
  if(!db)throw new Error('Database unavailable');
  const started=Date.now();
  const result=await measureDbRead(db,'flights.acis-list',()=>db.request().input('FlightDate',sql.Date,plan.parameters.FlightDate)
    .input('ArrDep',sql.Char(1),plan.parameters.ArrDep).input('Base',sql.Char(3),'LTH').query(plan.sql));
  console.info('[FlightData] Stage timing:',{stage:'acis-list',durationMs:Date.now()-started,outcome:'success',date:plan.parameters.FlightDate,arrDep:plan.parameters.ArrDep});
  const search=String(params.search||'').trim().toUpperCase();
  return (result.recordset||[]).map(mapAcisFlightRow).filter(f=>!search || [f.FlightNo,f.Route,f.Airline,f.AirlineName].some(v=>String(v||'').toUpperCase().includes(search)));
}
export async function readAcisFlight(flightId:number) {
  if(!Number.isSafeInteger(flightId)||flightId<=0)throw new Error('Invalid flight id');
  const db=await getDbConnection();if(!db)throw new Error('Database unavailable');
  const acis=mapAppSettings.flights?.acis;
  const source=acisSqlNamespace(acis?.database,acis?.schema);
  const row=await db.request().input('FlightId',sql.Int,flightId).query(`SELECT CONVERT(char(10),[FlightDate],23) AS [FlightDate] FROM ${source}.[Flight] WHERE [FlightId]=@FlightId`);
  const date=row.recordset?.[0]?.FlightDate;if(!date)return null;
  return (await readAcisFlights({date})).find(f=>f.FlightId===flightId)||null;
}
