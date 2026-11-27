/** Prevent asynchronous flight previews from overwriting a newer map route. */
export function createFlightNavigationGuard(getMapRouteVersion) {
  let sequence = 0;
  return {
    begin() {
      return {sequence: ++sequence, mapVersion: getMapRouteVersion()};
    },
    invalidate() {
      sequence++;
    },
    isSequenceCurrent(request) {
      return request?.sequence === sequence;
    },
    assertCurrent(request, expectedMapVersion = request?.mapVersion) {
      if (request?.sequence !== sequence || getMapRouteVersion() !== expectedMapVersion) {
        throw new Error('ROUTE_SUPERSEDED');
      }
    }
  };
}
