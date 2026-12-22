import { GROUND_FLOOR_ID } from '../config/selectableFloors.js';
// Observed in MappedIn3DModels (AreaList, SubCategories, Translation_Floors).
// Door coordinates/IDs are mapped; passage direction and access controls are NOT verified.
const FLOOR_IDS = Object.freeze({
  GF: GROUND_FLOOR_ID,
  '1F': 'm_41a38d6d0411d397',
  '3F': 'm_1523f7dcde647c40',
});

const entries = [
  ['A1', 'e_8465f953ea7e46b1', 'GF', 'terminal-access'],
  ['A2', 'e_99359525955062b4', 'GF', 'terminal-access'],
  ['A3', 'e_9f6706db11ca70a6', 'GF', 'terminal-access'],
  ['A4', 'e_78d53d03c950c31d', 'GF', 'terminal-access'],
  ['A5', 'e_c71c7b2f1593904a', 'GF', 'terminal-access'],
  ['A6', 'e_46baa9b936e058c8', 'GF', 'terminal-access'],
  ['C1', 'e_6ca6b7fdab6849b1', '1F', 'parking-connection'],
  ['C2', 'e_8bc75c4fda7e14c5', '1F', 'parking-connection'],
  ['C3', 'e_57a2643ae0665715', '1F', 'parking-connection'],
  ['C4', 'e_7b22916c37d75d96', '1F', 'parking-connection'],
  ['D1', 'e_3f36895d615a1fe5', '3F', 'terminal-access'],
  ['D2', 'e_f4f3e426eb72a4e1', '3F', 'terminal-access'],
  ['D3', 'e_bd6b5364f38f6643', '3F', 'terminal-access'],
  ['D4', 'e_897a826aae9f7ee8', '3F', 'terminal-access'],
  ['D5', 'e_a943b1d4b7f5ff6a', '3F', 'terminal-access'],
  ['D6', 'e_6938bbc0c93fef92', '3F', 'terminal-access'],
  ['D7', 'e_5c83e5d9a0fa1d14', '3F', 'terminal-access'],
  ['D8', 'e_b185bad6510d7217', '3F', 'terminal-access'],
  ['D9', 'e_308a05efcdfc0481', '3F', 'terminal-access'],
  ['D10', 'e_b6633eb9e6392483', '3F', 'terminal-access'],
  ['EXIT A', 'e_e04b3f938f59714f', '1F', 'arrival-public-exit'],
  ['EXIT B', 'e_e201f5c1ff9af27d', '1F', 'arrival-public-exit'],
  ['EXIT C', 'e_0ea29bfd17e10b6c', '1F', 'arrival-public-exit'],
  ['EXIT D', 'e_cd618fb378a43519', '1F', 'arrival-public-exit'],
];

export const TERMINAL_DOORS = Object.freeze(entries.map(([code, mappedinId, floorCode, kind]) => Object.freeze({
  code, mappedinId, floorCode, floorId: FLOOR_IDS[floorCode], kind,
  verificationStatus: 'database-observed', passageVerified: false,
})));

const doorsByCode = new Map(TERMINAL_DOORS.map(door => [door.code, door]));

export function findTerminalDoor(code) {
  return doorsByCode.get(String(code || '').trim().toUpperCase()) || null;
}

export function listTerminalDoors(kind) {
  return TERMINAL_DOORS.filter(door => !kind || door.kind === kind);
}
