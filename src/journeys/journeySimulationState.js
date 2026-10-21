const classes = ['domestic', 'international'];
const kinds = ['departure', 'arrival', 'transfer'];
const transferCodes = ['II', 'DI', 'DD', 'ID'];

// Normalize UI state once, for both planner input and animation eligibility.
export function simulationPreferences(input = {}) {
  const journeyKind = kinds.includes(input.journeyKind) ? input.journeyKind : undefined;
  const transferKind = transferCodes.includes(input.transferKind) ? input.transferKind : 'II';
  const transferFrom = journeyKind === 'transfer' ? (transferKind[0] === 'I' ? 'international' : 'domestic') : undefined;
  const transferTo = journeyKind === 'transfer' ? (transferKind[1] === 'I' ? 'international' : 'domestic') : undefined;
  return {
    profileId: input.profileId || 'full-t1',
    journeyKind,
    transferKind,
    transferFrom,
    transferTo,
    trafficClass: transferFrom || (classes.includes(input.trafficClass) ? input.trafficClass : undefined),
    mobility: input.mobility === 'accessible' ? 'accessible' : 'standard',
    followCamera: input.followCamera !== false,
    requireProcedure: Boolean(journeyKind)
  };
}

const validCoordinate = coordinate => coordinate && Number.isFinite(coordinate.latitude)
  && Number.isFinite(coordinate.longitude) && typeof (coordinate.floorId || coordinate.floor?.id) === 'string'
  && Boolean(coordinate.floorId || coordinate.floor?.id);

// Procedure planner has to successfully resolve and verify the actual route.
// A physical wayfinding route or illustrative sequence cannot simulate a checkpoint crossing.
export function hasPlayableJourneyRoute(route, input) {
  const selected = simulationPreferences(input);
  const context = route?.context;
  if (!selected.requireProcedure || route?.procedureVerified !== true || !context
    || !Array.isArray(route.coordinates) || route.coordinates.length < 2
    || !route.coordinates.every(validCoordinate)) return false;
  if (context.journeyKind !== selected.journeyKind || context.profileId !== selected.profileId
    || context.trafficClass !== selected.trafficClass) return false;
  return selected.journeyKind !== 'transfer' || (context.transferFrom === selected.transferFrom
    && context.transferTo === selected.transferTo);
}
