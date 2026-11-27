export function shouldRenderFlightNavigationActions(meta) {
  return !meta?.navigationBlockedByStatus;
}

/**
 * @param {{
 *   action: 'checkin' | 'gate' | 'route' | 'belt' | 'arrival-route',
 *   isKioskMode?: boolean,
 *   kioskOrigin?: any,
 *   currentOrigin?: any,
 *   checkin?: any,
 *   entrance?: any,
 *   gate?: any,
 *   belt?: any
 * }} options
 */
export function buildFlightWayfindingPlan({
  action,
  isKioskMode = false,
  kioskOrigin = null,
  currentOrigin = null,
  checkin = null,
  entrance = null,
  gate = null,
  belt = null,
  flightContext = null,
  journeyContext = null
} = {}) {
  const context = (flightContext || journeyContext) ? {journeyContext:{...journeyContext,...(flightContext?{trafficClass:flightContext.TrafficClass || flightContext.trafficClass || undefined}:{}),flightContext,
    journeyKind: flightContext?.ArrDep === 'A' || action === 'belt' || action === 'arrival-route' ? 'arrival' : 'departure'}} : {};
  if (action === 'arrival-route') {
    return {
      origin: gate,
      destination: belt,
      stopovers: [],
      ...context
    };
  }
  if (action === 'route') {
    return {
      origin: isKioskMode ? kioskOrigin : null,
      destination: gate,
      stopovers: isKioskMode ? (checkin ? [checkin] : []) : [entrance, checkin],
      ...context
    };
  }

  const destinations = {
    checkin,
    gate,
    belt
  };

  return {
    origin: isKioskMode ? kioskOrigin : currentOrigin,
    destination: destinations[action] ?? null,
    stopovers: [],
    ...context
  };
}
