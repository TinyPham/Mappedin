export type FlightPathSource = 'published-network' | 'flightradar24';
export type FlightPathMode = FlightPathSource | 'auto';

export interface FlightPathConfig {
  mode: FlightPathMode;
  tokenEnv: string;
  localTimezone: 'Asia/Ho_Chi_Minh';
  localUtcOffsetMinutes: number;
  publishedTimeoutMs: number;
  maxPublishedPoints: number;
  maxSegments: number;
  fr24: {
    baseUrl: string;
    summaryPath: string;
    tracksPath: string;
    apiVersion: string;
    timeoutMs: number;
    maxSummaryResults: number;
    maxTrackPoints: number;
    maxResponseBytes: number;
    actualTimeWindowSeconds: number;
    scheduledTimeWindowSeconds: number;
    firstSeenLookbackSeconds: number;
    maxFlightDurationSeconds: number;
    maxTrackGapSeconds: number;
    maxTrackSpeedMetersPerSecond: number;
    endpointCoverageToleranceSeconds: number;
    observedSources: readonly string[];
    maxRetentionSeconds: number;
  };
}

/** The only production provider switch. No environment-based mode override. */
export const flightPathConfig: Readonly<FlightPathConfig> = Object.freeze({
  mode: 'auto', // FR24 first when configured; otherwise only sourced published segments.
  // mode: 'published-network', // Explicit reference-only operation.
  // mode: 'flightradar24', // Requires a real API subscription and FR24_API_TOKEN.
  tokenEnv: 'FR24_API_TOKEN',
  localTimezone: 'Asia/Ho_Chi_Minh',
  localUtcOffsetMinutes: 420,
  publishedTimeoutMs: 8000,
  maxPublishedPoints: 20000,
  maxSegments: 2000,
  fr24: Object.freeze({
    baseUrl: 'https://fr24api.flightradar24.com',
    summaryPath: '/api/flight-summary/full',
    tracksPath: '/api/flight-tracks',
    apiVersion: 'v1',
    timeoutMs: 8000, // Each of at most two sequential requests, including body.
    maxSummaryResults: 100, // A saturated response cannot establish uniqueness.
    maxTrackPoints: 20000,
    maxResponseBytes: 8 * 1024 * 1024,
    actualTimeWindowSeconds: 45 * 60,
    scheduledTimeWindowSeconds: 2 * 60 * 60,
    firstSeenLookbackSeconds: 36 * 60 * 60, // Summary filters first_seen, not landing.
    maxFlightDurationSeconds: 36 * 60 * 60,
    maxTrackGapSeconds: 5 * 60,
    maxTrackSpeedMetersPerSecond: 400,
    endpointCoverageToleranceSeconds: 10 * 60, // Observation bounds only; never invents endpoint coverage.
    observedSources: Object.freeze(['ADSB', 'MLAT', 'UAT']),
    maxRetentionSeconds: 30 * 24 * 60 * 60, // No cache is implemented here.
  }),
});

/** Reject unsafe/unbounded overrides before any credential or network use. */
export function validateFlightPathConfig(config: FlightPathConfig): string | undefined {
  if (!config || !['auto', 'published-network', 'flightradar24'].includes(config.mode)) return 'invalid_provider_config';
  if (config.localTimezone !== 'Asia/Ho_Chi_Minh' || config.localUtcOffsetMinutes !== 420 ||
      !/^[A-Z_][A-Z0-9_]*$/.test(config.tokenEnv)) return 'invalid_provider_config';
  const bounded = (n: number, min: number, max: number) => Number.isInteger(n) && n >= min && n <= max;
  if (!bounded(config.publishedTimeoutMs, 1, 60000) || !bounded(config.maxPublishedPoints, 1, 100000) ||
      !bounded(config.maxSegments, 1, 20000)) return 'invalid_provider_config';
  const c = config.fr24;
  if (!c || c.baseUrl !== flightPathConfig.fr24.baseUrl || c.summaryPath !== flightPathConfig.fr24.summaryPath ||
      c.tracksPath !== flightPathConfig.fr24.tracksPath || c.apiVersion !== 'v1') return 'invalid_fr24_endpoint_config';
  if (!bounded(c.timeoutMs, 1, 60000) || !bounded(c.maxSummaryResults, 1, 20000) ||
      !bounded(c.maxTrackPoints, 1, 100000) || !bounded(c.maxResponseBytes, 1, 32 * 1024 * 1024) ||
      !bounded(c.actualTimeWindowSeconds, 0, 12 * 3600) || !bounded(c.scheduledTimeWindowSeconds, 0, 12 * 3600) ||
      !bounded(c.firstSeenLookbackSeconds, 1, 7 * 86400) || !bounded(c.maxFlightDurationSeconds, 1, 7 * 86400) ||
      c.firstSeenLookbackSeconds < c.maxFlightDurationSeconds ||
      !bounded(c.maxTrackGapSeconds, 1, 3600) || !bounded(c.maxTrackSpeedMetersPerSecond, 1, 1000) ||
      !bounded(c.endpointCoverageToleranceSeconds, 0, 3600) || !bounded(c.maxRetentionSeconds, 0, 30 * 86400) ||
      !Array.isArray(c.observedSources) || !c.observedSources.length ||
      c.observedSources.some(s => !['ADSB', 'MLAT', 'UAT'].includes(s))) return 'invalid_fr24_limits_config';
  return undefined;
}
