import {readAcisFlights,readAcisFlight,selectFlightSource} from './acisFlightRepository';
import {readRemoteFlights,readRemoteFlight} from './remoteFlightFeed';
import {acisSqlNamespace} from './acisFlightAdapter';
import {mapAppSettings} from '../config/mapAppSettings';
import { getDbConnection, sql } from '../db';
import fs from 'fs';
import path from 'path';
import { regularCheckInCounters, selectPrimaryMappedCheckIn } from './checkInCounterSpec';
import type { FlightNavigationPayload, FlightRecord } from './flightModels';
import { enrichFlightsWithAirportMetadata } from './flightAirportMetadata';
import type { AirportCatalogRow } from './flightAirportMetadata';

const DEFAULT_FLIGHT_DATABASE_NAME = 'LongThanhFlightBK';
const DEFAULT_FLIGHT_SCHEMA = 'dbo';

type FlightDataSettings = {
  databaseName: string;
  schema: string;
};

const GATE_MAPPING_TABLE = 'dbo.FlightGateNavigationMap';
const BELT_MAPPING_TABLE = 'dbo.FlightBeltNavigationMap';
const CHECKIN_MAPPING_TABLE = 'dbo.FlightCheckInCounterNavigationMap';

function findAppSettingsPath() {
  for (const candidate of [
    path.join(__dirname, 'appsettings.json'),
    path.join(__dirname, '..', 'appsettings.json'),
    path.join(__dirname, '..', '..', 'appsettings.json')
  ]) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

function loadFlightDataSettings(): Partial<FlightDataSettings> {
  const appSettingsPath = findAppSettingsPath();
  if (!appSettingsPath) return {};

  try {
    const appSettings = JSON.parse(fs.readFileSync(appSettingsPath, 'utf-8'));
    return {
      databaseName: appSettings.FlightData?.DatabaseName,
      schema: appSettings.FlightData?.Schema
    };
  } catch (error) {
    console.warn('[FlightData] Unable to read FlightData settings from appsettings.json:', error);
    return {};
  }
}

function getFlightDataSettings(): FlightDataSettings {
  const appSettings = process.env.EMAP_CONFIG_SOURCE === 'environment' ? {} : loadFlightDataSettings();

  return {
    databaseName: mapAppSettings.flights?.legacy?.database ?? (process.env.FLIGHT_DB_NAME || appSettings.databaseName || DEFAULT_FLIGHT_DATABASE_NAME),
    schema: mapAppSettings.flights?.legacy?.schema ?? (process.env.FLIGHT_DB_SCHEMA || appSettings.schema || DEFAULT_FLIGHT_SCHEMA)
  };
}

function assertSqlIdentifier(value: string, settingName: string) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(`Invalid FlightData.${settingName} value: ${value}`);
  }
}

function buildFlightProcName(name: string, settings: FlightDataSettings = getFlightDataSettings()) {
  assertSqlIdentifier(settings.databaseName, 'DatabaseName');
  assertSqlIdentifier(settings.schema, 'Schema');
  assertSqlIdentifier(name, 'ProcedureName');

  return `${settings.databaseName}.${settings.schema}.${name}`;
}

function flightProc(name: string) {
  return buildFlightProcName(name);
}

type FlightStageEvent = {
  stage: string;
  durationMs: number;
  outcome: 'success' | 'error';
};

async function measureFlightStage<T>(
  stage: string,
  operation: () => Promise<T>,
  report: (event: FlightStageEvent) => void = (event) => console.info('[FlightData] Stage timing:', event),
  now: () => number = Date.now
): Promise<T> {
  const startedAt = now();

  try {
    const result = await operation();
    report({ stage, durationMs: Math.max(0, now() - startedAt), outcome: 'success' });
    return result;
  } catch (error) {
    report({ stage, durationMs: Math.max(0, now() - startedAt), outcome: 'error' });
    throw error;
  }
}

function uniqueNumbers(values: Array<number | null | undefined>) {
  return Array.from(new Set(values.filter((value): value is number => Number.isInteger(value) && Number(value) > 0)));
}

function uniqueCounterPairs(flights: FlightRecord[]) {
  const pairs = new Map<string, { island: string; counterNo: number }>();
  for (const flight of flights) {
    const island = String(flight.CheckInIsland || '').trim().toUpperCase();
    if (!island) continue;
    for (const counterNo of regularCheckInCounters(island, flight.CheckInCounterSpec)) {
      pairs.set(`${island}:${counterNo}`, { island, counterNo });
    }
  }
  return Array.from(pairs.values());
}

async function queryNumberToMappedinIdMap(
  db: Awaited<ReturnType<typeof getDbConnection>>,
  tableName: string,
  numberColumn: string,
  values: number[]
) {
  const result = new Map<number, string>();
  if (!db || values.length === 0) return result;

  const request = db.request();
  const valueFilters = values.map((value, index) => {
    request.input(`value_${index}`, sql.Int, value);
    return `@value_${index}`;
  });

  const query = `
    IF OBJECT_ID(N'${tableName}', N'U') IS NULL
    BEGIN
      SELECT CAST(NULL AS INT) AS ValueNo, CAST(NULL AS NVARCHAR(100)) AS MappedinID WHERE 1 = 0;
    END
    ELSE
    BEGIN
      SELECT ${numberColumn} AS ValueNo, MappedinID
      FROM ${tableName}
      WHERE ISNULL(IsActive, 1) = 1
        AND ${numberColumn} IN (${valueFilters.join(', ')});
    END
  `;

  const rows = await request.query(query);
  for (const row of rows.recordset || []) {
    if (Number.isInteger(row.ValueNo) && row.MappedinID) {
      result.set(Number(row.ValueNo), String(row.MappedinID));
    }
  }

  return result;
}

async function queryCheckInMappings(
  db: Awaited<ReturnType<typeof getDbConnection>>,
  pairs: Array<{ island: string; counterNo: number }>
) {
  const result = new Map<string, string>();
  if (!db || pairs.length === 0) return result;

  const request = db.request();
  const predicates: string[] = [];

  pairs.forEach((pair, index) => {
    request.input(`island_${index}`, sql.Char(1), pair.island);
    request.input(`counter_${index}`, sql.Int, pair.counterNo);
    predicates.push(`(CheckInIsland = @island_${index} AND CounterNo = @counter_${index})`);
  });

  const query = `
    IF OBJECT_ID(N'${CHECKIN_MAPPING_TABLE}', N'U') IS NULL
    BEGIN
      SELECT CAST(NULL AS CHAR(1)) AS CheckInIsland, CAST(NULL AS INT) AS CounterNo, CAST(NULL AS NVARCHAR(100)) AS MappedinID WHERE 1 = 0;
    END
    ELSE
    BEGIN
      SELECT CheckInIsland, CounterNo, MappedinID
      FROM ${CHECKIN_MAPPING_TABLE}
      WHERE ISNULL(IsActive, 1) = 1
        AND (${predicates.join(' OR ')});
    END
  `;

  const rows = await request.query(query);
  for (const row of rows.recordset || []) {
    const island = String(row.CheckInIsland || '').trim().toUpperCase();
    const counterNo = Number(row.CounterNo);
    if (island && Number.isInteger(counterNo) && row.MappedinID) {
      result.set(`${island}:${counterNo}`, String(row.MappedinID));
    }
  }

  return result;
}

function enrichFlightsWithNavigationMappings(
  flights: FlightRecord[],
  gateMap: Map<number, string>,
  beltMap: Map<number, string>,
  checkInMap: Map<string, string>
) {
  return flights.map((flight) => {
    const assignedGate = mappedGateNumber(flight);
    const gateMappedinId = assignedGate ? gateMap.get(assignedGate) ?? null : null;
    const beltMappedinId = flight.Belt ? beltMap.get(flight.Belt) ?? null : null;
    const primaryCheckInMappedinId = selectPrimaryMappedCheckIn(flight, checkInMap)?.mappedinId ?? null;

    return {
      ...flight,
      Gate_MappedinID: gateMappedinId,
      Belt_MappedinID: beltMappedinId,
      PrimaryCheckIn_MappedinID: primaryCheckInMappedinId,
      HasCheckInMapping: Boolean(primaryCheckInMappedinId),
      HasGateNavigation: Boolean(gateMappedinId),
      HasBeltNavigation: Boolean(beltMappedinId)
    } satisfies FlightRecord;
  });
}

// AGATE and DGATE are the flight-specific resources; Gate remains the legacy fallback.
function mappedGateNumber(flight: Pick<FlightRecord, 'ArrDep' | 'AGATE' | 'DGATE' | 'Gate'>): number | null {
  const value = flight.ArrDep === 'A' ? (flight.AGATE ?? flight.Gate)
    : (flight.DGATE ?? flight.Gate);
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function airportCatalogSource() {
  const acis = mapAppSettings.flights?.acis;
  return `${acis?.database ?? 'ACISPLTH'}.${acis?.schema ?? 'dbo'}.ListAirport`;
}

async function queryAirportCatalog(
  db: Awaited<ReturnType<typeof getDbConnection>>,
  codes: string[]
): Promise<AirportCatalogRow[]> {
  const request = db.request();
  const parameters = codes.map((code, index) => {
    request.input(`airport_${index}`, sql.Char(3), code);
    return `@airport_${index}`;
  });
  const acis = mapAppSettings.flights?.acis;
  const source = acisSqlNamespace(acis?.database, acis?.schema);
  const result = await request.query(`
    SELECT [IATACode], [ICAOCode], [AirportName], [CityName], [Country], [Latitude], [Longitude]
    FROM ${source}.[ListAirport]
    WHERE [IATACode] IN (${parameters.join(', ')});
  `);
  return result.recordset || [];
}

async function queryFlightDetails(
  db: Awaited<ReturnType<typeof getDbConnection>>,
  flightId: number
): Promise<Partial<Pick<FlightRecord, 'FlightNo' | 'FlightDate' | 'Route' | 'Airline' | 'ScheduledTime' | 'EstimatedTime' | 'ActualTime'>>> {
  try {
    const settings = getFlightDataSettings();
    assertSqlIdentifier(settings.databaseName, 'DatabaseName');
    assertSqlIdentifier(settings.schema, 'Schema');
    const result = await db.request().input('FlightId', sql.BigInt, flightId).query(`
      SELECT [FlightNo], CONVERT(VARCHAR(10), [FlightDate], 23) AS [FlightDate], [Route], [Airline],
        CONVERT(VARCHAR(8),[ScheduledTime],108) AS [ScheduledTime],
        CONVERT(VARCHAR(8),[EstimatedTime],108) AS [EstimatedTime],
        CONVERT(VARCHAR(8),[ActualTime],108) AS [ActualTime]
      FROM [${settings.databaseName}].[${settings.schema}].[Flight]
      WHERE [FlightId] = @FlightId;
    `);
    const row = result.recordset?.[0];
    return row ? { FlightNo: row.FlightNo, FlightDate: row.FlightDate, Route: row.Route, Airline: row.Airline,
      ScheduledTime:row.ScheduledTime,EstimatedTime:row.EstimatedTime,ActualTime:row.ActualTime } : {};
  } catch {
    // A supplemental SELECT must not take down the navigation resources from the procedure.
    return {};
  }
}

export async function getFlights(params: {
  date?: string | null;
  arrDep?: string | null;
  search?: string | null;
  source?: string;
}) {
  const db = await getDbConnection();
  if (!db) {
    throw new Error('Database connection currently unavailable');
  }

  const source=selectFlightSource(params.source);
  const result = source==='remote' ? {recordset:await readRemoteFlights({...params,arrDep:params.arrDep as 'A'|'D'|null})} : source==='acisplth' ? {recordset:await readAcisFlights(params)} : await measureFlightStage('stored-procedure', () => db.request()
    .input('FlightDate', sql.Date, params.date || null)
    .input('ArrDep', sql.Char(1), params.arrDep || null)
    .input('Search', sql.NVarChar(100), params.search || null)
    .execute(flightProc('SP_GetFlights')));

  const flights = (result.recordset || []) as FlightRecord[];
  if (flights.length === 0) return flights;

  const gateMap = await measureFlightStage('gate-mapping', () =>
    queryNumberToMappedinIdMap(db, GATE_MAPPING_TABLE, 'GateNo', uniqueNumbers(flights.map(mappedGateNumber)))
  );
  const beltMap = await measureFlightStage('belt-mapping', () =>
    queryNumberToMappedinIdMap(db, BELT_MAPPING_TABLE, 'BeltNo', uniqueNumbers(flights.map((flight) => flight.Belt)))
  );
  const checkInMap = await measureFlightStage('checkin-mapping', () =>
    queryCheckInMappings(db, uniqueCounterPairs(flights))
  );

  return enrichFlightsWithAirportMetadata(
    enrichFlightsWithNavigationMappings(flights, gateMap, beltMap, checkInMap),
    codes => measureFlightStage('airport-catalog', () => queryAirportCatalog(db, codes)),
    airportCatalogSource()
  );
}

export async function getFlightNavigationTargets(flightId: number, options: {source?:string} = {}): Promise<FlightNavigationPayload> {
  const db = await getDbConnection();
  if (!db) {
    throw new Error('Database connection currently unavailable');
  }

  const source=selectFlightSource(options.source);
  const acis=source!=='legacy';
  const nativeFlight=source==='remote'?await readRemoteFlight(flightId):acis?await readAcisFlight(flightId):null;
  const nativeCounters=nativeFlight?.CheckInIsland?regularCheckInCounters(nativeFlight.CheckInIsland,nativeFlight.CheckInCounterSpec).map(counterNo=>({FlightId:flightId,CheckInIsland:nativeFlight.CheckInIsland!,CounterNo:counterNo})):[];
  const result = acis ? {recordsets:[[nativeFlight].filter(Boolean),nativeCounters]} : await db.request()
    .input('FlightId', sql.BigInt, flightId)
    .execute(flightProc('SP_GetFlightNavigationTargets'));

  const recordsets = result.recordsets || [];
  const navigationFlight = ((recordsets[0]?.[0] || null) as FlightNavigationPayload['flight']);
  const counters = ((recordsets[1] || []) as FlightNavigationPayload['counters']).map((counter) => ({
    ...counter,
    CheckInIsland: String(counter.CheckInIsland || '').trim().toUpperCase()
  })).filter(counter => regularCheckInCounters(counter.CheckInIsland,String(counter.CounterNo)).length > 0);

  if (!navigationFlight) {
    return { flight: null, counters: [] };
  }

  const [flight] = await enrichFlightsWithAirportMetadata(
    [{ ...navigationFlight, ...(acis ? {} : await queryFlightDetails(db, flightId)) }],
    codes => queryAirportCatalog(db, codes),
    airportCatalogSource()
  );

  const gateNumber = mappedGateNumber(flight);
  const gateMap = await queryNumberToMappedinIdMap(db, GATE_MAPPING_TABLE, 'GateNo', uniqueNumbers([gateNumber]));
  const beltMap = await queryNumberToMappedinIdMap(db, BELT_MAPPING_TABLE, 'BeltNo', uniqueNumbers([flight.Belt]));
  const checkInMap = await queryCheckInMappings(
    db,
    counters.map((counter) => ({ island: counter.CheckInIsland, counterNo: counter.CounterNo }))
  );
  const primaryCheckInMappedinId = selectPrimaryMappedCheckIn(flight, checkInMap)?.mappedinId ?? null;

  return {
    flight: {
      ...flight,
      Gate_MappedinID: gateNumber ? gateMap.get(gateNumber) ?? null : null,
      Belt_MappedinID: flight.Belt ? beltMap.get(flight.Belt) ?? null : null,
      PrimaryCheckIn_MappedinID: primaryCheckInMappedinId,
      HasGateNavigation: Boolean(gateNumber ? gateMap.get(gateNumber) ?? null : null),
      HasBeltNavigation: Boolean(flight.Belt ? beltMap.get(flight.Belt) ?? null : null),
      HasCheckInMapping: Boolean(primaryCheckInMappedinId)
    },
    counters: counters.map((counter) => ({
      ...counter,
      CheckIn_MappedinID: checkInMap.get(`${counter.CheckInIsland}:${counter.CounterNo}`) ?? null
    }))
  };
}

export const __testables = {
  buildFlightProcName,
  flightProc,
  measureFlightStage
};
