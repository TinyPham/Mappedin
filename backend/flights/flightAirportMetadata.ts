import type { FlightAirport, FlightAirportMetadata } from './flightModels';

export const AIRPORT_METADATA_SOURCE = 'ACISPLTH.dbo.ListAirport';

type FlightRoute = { Route?: string | null; ArrDep: string };
export type AirportCatalogRow = {
  IATACode: unknown;
  ICAOCode?: unknown;
  AirportName?: unknown;
  CityName?: unknown;
  Country?: unknown;
  Latitude?: unknown;
  Longitude?: unknown;
};
export type AirportCatalogReader = (iataCodes: string[]) => Promise<AirportCatalogRow[]>;

// Route is ordered origin-destination. Never reverse a conflicting route or infer it from FlightNo.
export function parseFlightAirportCodes(flight: FlightRoute): { originCode: string; destinationCode: string } | null {
  const match = typeof flight.Route === 'string'
    ? /^([A-Z]{3})\s*-\s*([A-Z]{3})$/.exec(flight.Route.trim().toUpperCase()) : null;
  if (!match) return null;
  const [, originCode, destinationCode] = match;
  if (originCode === destinationCode) return null;
  if (flight.ArrDep === 'A' ? destinationCode !== 'LTH'
    : flight.ArrDep === 'D' ? originCode !== 'LTH' : true) return null;
  return { originCode, destinationCode };
}

function catalogText(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null;
}

function catalogCoordinate(value: unknown, limit: number): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  const number = Number(value);
  return Number.isFinite(number) && Math.abs(number) <= limit ? number : null;
}

export function airportMetadataFromRow(row: AirportCatalogRow): FlightAirport | null {
  const iataCode = catalogText(row.IATACode)?.toUpperCase();
  if (!iataCode || !/^[A-Z]{3}$/.test(iataCode)) return null;
  return {
    iataCode,
    icaoCode: catalogText(row.ICAOCode)?.toUpperCase() ?? null,
    name: catalogText(row.AirportName),
    city: catalogText(row.CityName),
    country: catalogText(row.Country),
    latitude: catalogCoordinate(row.Latitude, 90),
    longitude: catalogCoordinate(row.Longitude, 180)
  };
}

export async function enrichFlightsWithAirportMetadata<T extends FlightRoute>(
  flights: readonly T[],
  readAirports: AirportCatalogReader,
  catalogSource = AIRPORT_METADATA_SOURCE
): Promise<Array<T & FlightAirportMetadata>> {
  const routes = flights.map(parseFlightAirportCodes);
  const codes = Array.from(new Set(routes.flatMap(route => route ? [route.originCode, route.destinationCode] : [])));
  const airports = new Map<string, FlightAirport>();
  if (codes.length) {
    try {
      for (const row of await readAirports(codes)) {
        const airport = airportMetadataFromRow(row);
        if (airport) airports.set(airport.iataCode, airport);
      }
    } catch {
      // Catalog access is optional; never expose SQL errors or prevent flight/navigation responses.
      airports.clear();
    }
  }
  return flights.map((flight, index) => {
    const route = routes[index];
    const OriginAirport = route ? airports.get(route.originCode) ?? null : null;
    const DestinationAirport = route ? airports.get(route.destinationCode) ?? null : null;
    return {
      ...flight,
      OriginAirport,
      DestinationAirport,
      ...(OriginAirport || DestinationAirport ? { AirportMetadataSource: catalogSource } : {})
    };
  });
}
