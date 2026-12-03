import type { FlightDirection, FlightRecord } from './flightModels';
import {regularCheckInCounters} from './checkInCounterSpec';

export interface AcisFlightQueryConfig {
  date: string;
  arrDep?: FlightDirection | null;
  base?: 'LTH';
  source?: 'acisplth';
  database?: string;
  schema?: string;
}

export interface AcisFlightRecord extends FlightRecord {
  Source: 'ACISPLTH';
  IsLive: false;
  BaseStation: 'LTH';
  LifecycleStatus: boolean | null;
  OperationalStatus: string | null;
  RawStatus: string | null;
  PassengerStatusText: string | null;
  PassengerStatusTextEn: string | null;
  FLST: string | null;
  FIDS_Remark: string | null;
  Terminal: string | null;
  AirlineName: string | null;
  OperationalGateCode: string | null;
  OperationalBeltCode: string | null;
  ScheduledDateTime: string | null;
  EstimatedDateTime: string | null;
  ActualDateTime: string | null;
  EIBTDateTime: string | null;
}

export function acisSqlNamespace(database = 'ACISPLTH', schema = 'dbo') {
  for (const identifier of [database, schema]) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(identifier)) throw new Error('Invalid ACIS SQL namespace');
  }
  return `[${database}].[${schema}]`;
}

function validDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1];
}

/** Pure opt-in query plan. Bind parameters as sql.Date, sql.Char(1), sql.Char(3).
 * No connection, environment access, source switching, or DB writes.
 * WARNING: the inspected FIDS view itself embeds NOLOCK. Adding a contrary
 * hint conflicts (SQL 4138); this query cannot repair the view's isolation.
 */
export function buildAcisFlightQuery(config: AcisFlightQueryConfig) {
  if (!config || !validDate(config.date)) throw new Error('A valid YYYY-MM-DD flight date is required');
  if (config.base !== undefined && config.base !== 'LTH') throw new Error('Only base LTH is supported');
  if (config.source !== undefined && config.source !== 'acisplth') throw new Error('Unsupported flight source');
  if (config.arrDep !== undefined && config.arrDep !== null && config.arrDep !== 'A' && config.arrDep !== 'D')
    throw new Error('Direction must be A or D');

  // Resolve the original five-character DateHHmm keys through ListTime.
  // TimeMinute contains signed day offsets; TimeFIDS alone loses that sign.
  const resolvedTime = (alias: string) =>
    `CONVERT(varchar(19), DATEADD(MINUTE, [${alias}].[TimeMinute], CAST([v].[FlightDate] AS datetime2)), 126)`;
  const source = acisSqlNamespace(config.database, config.schema);
  const sql = `SELECT
  [v].[FlightId], [v].[FlightNo], CONVERT(char(10), [v].[FlightDate], 23) AS [FlightDate],
  [v].[ArrDep], [v].[Route], [v].[Carrier] AS [Airline], [v].[CarrierName] AS [AirlineName],
  [v].[Status] AS [LifecycleStatus], [info].[OperationalStatus], [info].[InputSource], [passenger].[PassengerStatusText], [passenger].[PassengerStatusTextEn],
  [v].[A_FLTST], [v].[D_FLTST], [v].[FIDS_Remark], [v].[RouteType],
  [v].[Terminal], [v].[AGATE], [v].[DGATE], [v].[Belt], [v].[CkiRow],
  [v].[APRK], [v].[EXIT], [v].[Lobby], [v].[SIBT], [v].[SOBT], [v].[EIBT],
  ${resolvedTime('scheduled')} AS [ScheduledDateTime],
  ${resolvedTime('estimated')} AS [EstimatedDateTime],
  ${resolvedTime('actual')} AS [ActualDateTime],
  ${resolvedTime('eibt')} AS [EIBTDateTime]
FROM ${source}.[vw_FIDS_Flights] AS [v]
OUTER APPLY (
  SELECT MAX(CASE WHEN [fi].[ListFlightInfoId] = 1 THEN [fi].[InfoValue] END) AS [OperationalStatus],
    MAX(CASE WHEN [fi].[ListFlightInfoId] = 10 THEN [fi].[InfoValue] END) AS [EstimatedRaw],
    MAX(CASE WHEN [fi].[ListFlightInfoId] = 9 THEN [fi].[InputSource] END) AS [InputSource]
  FROM ${source}.[FlightInfo] AS [fi]
  WHERE [fi].[FlightId] = [v].[FlightId] AND [fi].[ListFlightInfoId] IN (1, 9, 10)
) AS [info]
OUTER APPLY (
  SELECT TOP (1) [remark].[DesVn] AS [PassengerStatusText], [remark].[DesEng] AS [PassengerStatusTextEn]
  FROM ${source}.[FIDS_Remark] AS [remark]
  WHERE [remark].[Code] = [v].[FIDS_Remark] AND [remark].[ArrDep] = [v].[ArrDep]
    AND [remark].[Status] = 1
  ORDER BY CASE WHEN [remark].[Priority] IS NULL THEN 1 ELSE 0 END,
    [remark].[Priority], [remark].[FIDS_RemarkId]
) AS [passenger]
LEFT JOIN ${source}.[ListTime] AS [scheduled]
  ON [scheduled].[TimeSTR] = CASE WHEN [v].[ArrDep] = 'A' THEN [v].[SIBT] ELSE [v].[SOBT] END
LEFT JOIN ${source}.[ListTime] AS [estimated]
  -- Seek using the varchar index. Retain the Unicode comparison as a residual
  -- so code-page conversion cannot introduce matches; max avoids truncation.
  ON [estimated].[TimeSTR] = CONVERT(varchar(max), [info].[EstimatedRaw])
    AND CONVERT(nvarchar(max), [estimated].[TimeSTR]) = [info].[EstimatedRaw]
LEFT JOIN ${source}.[ListTime] AS [actual]
  ON [actual].[TimeSTR] = CASE WHEN [v].[ArrDep] = 'A' THEN [v].[ALDT] ELSE [v].[ATOT] END
LEFT JOIN ${source}.[ListTime] AS [eibt]
  ON [eibt].[TimeSTR] = [v].[EIBT]
WHERE [v].[FlightDate] = @FlightDate
  AND (@ArrDep IS NULL OR [v].[ArrDep] = @ArrDep)
  AND LEN([v].[Route]) = 7
  AND (([v].[ArrDep] = 'A' AND RIGHT([v].[Route], 4) = '-' + @Base)
    OR ([v].[ArrDep] = 'D' AND LEFT([v].[Route], 4) = @Base + '-'))
ORDER BY [v].[FlightDate], [scheduled].[TimeMinute], [v].[FlightNo], [v].[FlightId]`;
  return { sql, parameters: { FlightDate: config.date, ArrDep: config.arrDep ?? null, Base: 'LTH' }, source: 'ACISPLTH' as const };
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null;
}

function resourceCode(value: unknown): string | null {
  const code = text(value) ?? (typeof value === 'number' && Number.isFinite(value) ? String(value) : null);
  return code && !/^(?:0+|-|unknown|null)$/i.test(code) ? code : null;
}

function resourceNumber(code: string | null): number | null {
  if (!code || !/^\d+$/.test(code)) return null;
  const value = Number(code);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function dateTime(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value)
    || !validDate(value.slice(0, 10))) throw new Error('Invalid ListTime-resolved datetime');
  return value;
}

// Verified dictionary codes only. Closed is not evidence of departure.
const passengerStatuses: Readonly<Record<string, string>> = Object.freeze({
  'A01-ARR': 'LANDED', 'A02-ARR': 'DELAYED', 'A04-ARR': 'DELAYED', 'A03-ARR': 'CANCELLED', 'L01-BDG':'DELAYED',
  'X02-CHK': 'CANCELLED', 'B02-ARR': 'BAGGAGE_LOADING', 'B03-ARR': 'BAGGAGE_DONE',
  'C01-CHK': 'CHECKIN_OPEN', 'C03-CHK': 'CLOSED', 'G01-BDG': 'BOARDING',
  'G02-BDG': 'LAST_CALL', 'G03-BDG': 'CLOSED', DEPARTED: 'DEPARTED'
});

/** Accept the query projection, not raw HHmm strings or driver Date objects.
 * Keep FlightDate as the source operational date; full datetimes retain rollover.
 * No implicit timezone conversion or synthetic assignment is performed.
 */
export function mapAcisFlightRow(row: Record<string, unknown>): AcisFlightRecord {
  if (!row || (typeof row.FlightId !== 'number' && typeof row.FlightId !== 'string')
    || !/^\d+$/.test(String(row.FlightId)) || !Number.isSafeInteger(Number(row.FlightId)) || Number(row.FlightId) <= 0)
    throw new Error('Invalid source FlightId');
  const flightNo = text(row.FlightNo);
  if (!flightNo) throw new Error('Missing source FlightNo');
  if (!validDate(row.FlightDate)) throw new Error('Invalid source FlightDate');
  if (row.ArrDep !== 'A' && row.ArrDep !== 'D') throw new Error('Invalid source direction');
  const route = text(row.Route);
  const airports = route && /^([A-Z]{3})-([A-Z]{3})$/.exec(route);
  if (!airports || airports[1] === airports[2] || (row.ArrDep === 'A' ? airports[2] !== 'LTH' : airports[1] !== 'LTH'))
    throw new Error('Source route does not match LTH direction');

  const scheduled = dateTime(row.ScheduledDateTime);
  const estimated = dateTime(row.EstimatedDateTime);
  const actual = dateTime(row.ActualDateTime);
  const gateCode = resourceCode(row.ArrDep === 'A' ? row.AGATE : row.DGATE);
  const beltCode = row.ArrDep === 'A' ? resourceCode(row.Belt) : null;
  const gate = resourceNumber(gateCode);
  const checkin=row.ArrDep==='D'&&typeof row.CkiRow==='string'?/^([A-J])(\d{1,2})(?:-([A-J])?(\d{1,2}))?$/.exec(row.CkiRow.trim().toUpperCase()):null;
  const validCheckin=checkin&&(!checkin[3]||checkin[3]===checkin[1])&&Number(checkin[2])<=Number(checkin[4]??checkin[2]);
  const island=validCheckin?checkin![1]:null;
  const counters=island?regularCheckInCounters(island,`${checkin![2]}-${checkin![4]??checkin![2]}`):[];
  const demo=row.InputSource==='EMAP-DEMO-V1';
  return {
    FlightId: Number(row.FlightId), SourceFlightId: Number(row.FlightId), FlightNo: flightNo,
    FlightDate: row.FlightDate, ArrDep: row.ArrDep, Route: route,
    Airline: text(row.Airline), AirlineName: text(row.AirlineName),
    Status: Object.prototype.hasOwnProperty.call(passengerStatuses, text(row.FIDS_Remark) ?? '')
      ? passengerStatuses[text(row.FIDS_Remark)!] : !text(row.FIDS_Remark)&&text(row.ArrDep==='A'?row.A_FLTST:row.D_FLTST)==='SCH'?'SCHEDULED':null,
    OperationalStatus: text(row.OperationalStatus), RawStatus: text(row.FIDS_Remark),
    PassengerStatusText: text(row.PassengerStatusText),
    PassengerStatusTextEn: text(row.PassengerStatusTextEn),
    LifecycleStatus: row.LifecycleStatus === true || row.LifecycleStatus === 1 ? true
      : row.LifecycleStatus === false || row.LifecycleStatus === 0 ? false : null,
    FLST: text(row.ArrDep === 'A' ? row.A_FLTST : row.D_FLTST), FIDS_Remark: text(row.FIDS_Remark),
    ScheduledTime: scheduled?.slice(11) ?? null, EstimatedTime: estimated?.slice(11) ?? null,
    ActualTime: actual?.slice(11) ?? null, ScheduledDateTime: scheduled, EstimatedDateTime: estimated,
    ActualDateTime: actual, EIBTDateTime: dateTime(row.EIBTDateTime),
    Gate: gate, AGATE: row.ArrDep === 'A' ? gate : null, DGATE: row.ArrDep === 'D' ? gate : null,
    Belt: resourceNumber(beltCode), OperationalGateCode: gateCode, OperationalBeltCode: beltCode,
    CkiRow: text(row.CkiRow), CheckInIsland: island, CheckInCounterSpec: counters.length?counters.join(','):null,
    Terminal: text(row.Terminal), APRK: text(row.APRK), EXIT: text(row.EXIT), Lobby: text(row.Lobby),
    TrafficClass: row.RouteType === 'D' ? 'domestic' : row.RouteType === 'I' ? 'international' : null,
    IsSimulatedCheckIn: demo&&row.ArrDep==='D', IsSimulatedGate: demo, IsSimulatedBelt: demo&&row.ArrDep==='A',
    Gate_MappedinID: null, Belt_MappedinID: null, PrimaryCheckIn_MappedinID: null,
    HasGateNavigation: false, HasBeltNavigation: false, HasCheckInMapping: false,
    Source: 'ACISPLTH', IsLive: false, BaseStation: 'LTH'
  };
}
