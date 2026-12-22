import changes from './groundFloorIdChanges.json' with { type: 'json' };

export const GROUND_FLOOR_ID = changes.m_dae8f26a40f6017f;

// Only exact, verified IDs from the previous T1 floor are aliases.
const replacements = new Map(Object.entries(changes));
/** @param {string | null | undefined} id */
export function currentMappedinId(id) {
  return id ? replacements.get(id) ?? id : id;
}

export const PASSENGER_FLOOR_IDS = Object.freeze([
  GROUND_FLOOR_ID,
  'm_41a38d6d0411d397',
  'm_d4b5674c0b15e099',
  'm_1523f7dcde647c40'
]);

const passengerFloorIdSet = new Set(PASSENGER_FLOOR_IDS);

export function isSelectableFloor(floor, overviewFloorId) {
  if (!floor?.id) return false;
  return floor.id === overviewFloorId || passengerFloorIdSet.has(floor.id);
}

export function selectFloorsForDropdown(floors, overviewFloorId) {
  return Array.isArray(floors)
    ? floors.filter((floor) => isSelectableFloor(floor, overviewFloorId))
    : [];
}
