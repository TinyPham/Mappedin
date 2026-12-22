import assert from 'node:assert/strict';
import { parseOverviewFloorSyncPayload } from './overviewFloorSync';

(() => {
  const payload = parseOverviewFloorSyncPayload({
    overviewFloorId: ' f_6fc6e4c92a4cdb17 '
  });

  assert.deepEqual(payload, {
    overviewFloorId: 'f_6fc6e4c92a4cdb17'
  });
})();

(() => {
  assert.throws(() => parseOverviewFloorSyncPayload({
    overviewFloorId: ''
  }), /required/i);
})();

(() => {
  assert.throws(() => parseOverviewFloorSyncPayload({
    overviewFloorId: 'm_ac567aa0069af653'
  }), /must start with f_/i);
})();

console.log('overviewFloorSync tests passed');
