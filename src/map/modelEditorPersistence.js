const copy = value => value == null ? null : JSON.parse(JSON.stringify(value));
let nextOperation = 0;
const operationId = () => globalThis.crypto?.randomUUID?.()
  ?? `model-editor-${Date.now().toString(36)}-${++nextOperation}-${Math.random().toString(36).slice(2)}`;
const fingerprint = value => JSON.stringify(value, (_, item) => {
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  }
  return item;
});
const validRevision = revision => Number.isSafeInteger(revision) && revision >= 0;

/** @typedef {{uuid: string, revision?: number | null}} ModelEditorIdentity */
/** @typedef {'optimistic' | 'deleting' | 'saved' | 'deleted' | 'restore' | 'retry' | 'hydrate'} ModelEditorSnapshotReason */
/** @typedef {{state: 'saving' | 'saved' | 'error', pending: number, dirty: boolean}} ModelEditorStatus */
/**
 * @template {ModelEditorIdentity} Model
 * @typedef {{
 *   operationId: string,
 *   saves: Array<Model & {expectedRevision: number | null}>,
 *   deletes: Array<{uuid: string, expectedRevision: number | null}>,
 * }} ModelEditorCommitRequest
 */

/**
 * Client persistence for ordinary models; the FLB controller remains separate.
 * Models have flat latitude/longitude/floorId/rotation/scale/elevation/revision
 * fields. Additional JSON metadata is preserved. All input, output, callback and
 * transport records are deep copies. No browser storage or timers are required.
 *
 * commit({operationId, saves:[{...model, expectedRevision}],
 *   deletes:[{uuid, expectedRevision}]}) must atomically return
 * {models:[...saved records with numeric revision], deleted:[uuid]}.
 * expectedRevision comes from confirmed state at dispatch (null for a create).
 *
 * save/saveBatch/delete/deleteBatch return Promise<true> on acknowledgement,
 * reject on failure, or resolve false for cancelled/fenced saves. Empty writes
 * and deleting an unknown/already-deleted UUID resolve true. Invalid inputs throw.
 * Failed operations retain their immutable request and lock overlapping writes
 * until retry: a lost acknowledgement must be resolved before rebasing successors.
 * retry() retries the current failures and returns Promise<true>, rejecting on
 * failure. Resubmitting an identical outstanding write reuses that operation;
 * identical failed saves/batches also retry it with the original operation ID.
 * Such a recovery never replaces a newer queued draft, even when the recovered
 * operation has the same content as that draft's earlier base.
 * Overlapping deletes reuse existing deletion intent; only newly requested UUIDs
 * produce another commit, and the returned promise waits for both operations.
 *
 * onSnapshot(recordOrNull, reason, uuid) always receives CURRENT visible state:
 *   optimistic: save draft applied synchronously;
 *   deleting: deletion hidden synchronously;
 *   saved/deleted: server acknowledgement (a newer draft still wins);
 *   restore: failure/cancellation rolls back only that operation;
 *   retry: retained intent reapplied; hydrate: server reconciliation.
 * Every transition invalidates the affected UUID's generation. canLoad(uuid)
 * describes current visibility; compare generation again before attaching a load.
 *
 * onStatus({state:'saving'|'saved'|'error', pending, dirty}) counts queued/running
 * OPERATIONS, excluding failures. dirty includes failures; beforeunload should
 * warn on dirty, or on hasPending() OR state === 'error'. Errors take precedence
 * while other UUIDs continue saving. onError(error,{operationId,saves,deletes})
 * receives a copy of the failed request. Callback exceptions are isolated.
 *
 * hydrate(models,{notify=true,token}) is full-list reconciliation. Capture
 * reconciliationToken() BEFORE starting a read; false means its token is stale.
 * Pending/failed UUIDs, lower revisions and local deletion tombstones are never
 * overwritten. notify:false suppresses snapshot callbacks, including removals.
 * After an explicit conflict (error.status or error.statusCode === 409), a read
 * begun AFTER the failure with a fresh token may reconcile a newer server base
 * (or absence). This discards that rejected intent and cancels its never-sent
 * overlapping successors; it never automatically writes drafts onto a new base.
 * Uncertain failures remain retained regardless of hydration, for same-ID retry.
 * initialModels are hydrated silently. No callback is emitted by construction.
 *
 * @template {ModelEditorIdentity} Model
 * @param {{
 *   commit: (request: ModelEditorCommitRequest<Model>) => unknown,
 *   onSnapshot?: (record: Model | null, reason: ModelEditorSnapshotReason, uuid: string) => void,
 *   onStatus?: (status: ModelEditorStatus) => void,
 *   onError?: (error: unknown, request: ModelEditorCommitRequest<Model>) => void,
 *   initialModels?: readonly Model[],
 *   coalesce?: boolean,
 * }} options
 */
export function createModelEditorPersistence({
  commit, onSnapshot = () => {}, onStatus = () => {}, onError = () => {}, initialModels = [],
  coalesce = false,
}) {
  if (typeof commit !== 'function') throw new TypeError('commit must be a function');
  const states = new Map();
  const operations = [];
  let epoch = 0;
  let scheduling = false;
  let reschedule = false;

  const call = (callback, ...args) => {
    try { callback(...args); } catch { /* Rendering/status errors cannot change persistence. */ }
  };
  const stateFor = uuid => {
    if (!states.has(uuid)) states.set(uuid, { confirmed: null, deleted: false, generation: 0 });
    return states.get(uuid);
  };
  const affects = uuid => operations.some(operation => operation.uuids.has(uuid));
  const deleting = uuid => states.get(uuid)?.deleted
    || operations.some(operation => operation.kind === 'delete' && operation.uuids.has(uuid));
  /** @param {string} uuid @returns {Model | null} */
  const snapshot = uuid => {
    const state = states.get(uuid);
    if (!state || state.deleted) return null;
    let record = state.confirmed;
    for (const operation of operations) {
      if (operation.phase === 'failed' || !operation.uuids.has(uuid)) continue;
      record = operation.kind === 'delete' ? null : operation.records.get(uuid);
    }
    return record ? copy(state.confirmed ? { ...record, revision: state.confirmed.revision } : record) : null;
  };
  const publish = (uuids, reason, notify = true) => {
    epoch++;
    for (const uuid of uuids) stateFor(uuid).generation++;
    if (notify) for (const uuid of uuids) call(onSnapshot, snapshot(uuid), reason, uuid);
  };
  const status = () => {
    const pending = operations.filter(operation => operation.phase !== 'failed').length;
    call(onStatus, {
      state: operations.some(operation => operation.phase === 'failed') ? 'error' : pending ? 'saving' : 'saved',
      pending, dirty: operations.length > 0,
    });
  };
  const validateUuids = uuids => {
    if (uuids.some(uuid => typeof uuid !== 'string' || !uuid.trim())) {
      throw new TypeError('Every model must have a nonempty UUID');
    }
    if (new Set(uuids).size !== uuids.length) throw new TypeError('Duplicate UUID in operation');
  };
  const recordsFrom = models => {
    if (!Array.isArray(models)) throw new TypeError('models must be an array');
    validateUuids(models.map(model => model?.uuid));
    return models.map(model => {
      if (model.revision != null && !validRevision(model.revision)) {
        throw new TypeError('Model revision must be a nonnegative safe integer or null');
      }
      const record = copy(model);
      delete record.expectedRevision;
      return record;
    });
  };
  const newAttempt = operation => {
    operation.recovering = Boolean(operation.request);
    operation.phase = 'queued';
    operation.promise = new Promise((resolve, reject) => {
      operation.resolve = resolve;
      operation.reject = reject;
    });
    return operation.promise;
  };
  const remove = operation => operations.splice(operations.indexOf(operation), 1);
  const requestFor = operation => ({
    operationId: operation.id,
    saves: operation.kind === 'save' ? [...operation.records.values()].map(record => ({
      ...copy(record), expectedRevision: stateFor(record.uuid).confirmed?.revision ?? null,
    })) : [],
    deletes: operation.kind === 'delete' ? [...operation.uuids].map(uuid => ({
      uuid, expectedRevision: stateFor(uuid).confirmed?.revision ?? null,
    })) : [],
  });
  const acknowledgement = (operation, response) => {
    const result = copy(response);
    const invalid = () => { throw new Error('Invalid commit acknowledgement'); };
    if (!result || !Array.isArray(result.models) || !Array.isArray(result.deleted)) invalid();
    const saved = new Map();
    for (const record of result.models) {
      if (!record || !validRevision(record.revision) || saved.has(record.uuid)) invalid();
      saved.set(record.uuid, record);
    }
    const removed = new Set(result.deleted);
    if (saved.size !== operation.request.saves.length || removed.size !== result.deleted.length
      || removed.size !== operation.request.deletes.length) invalid();
    for (const record of operation.request.saves) {
      const actual = saved.get(record.uuid);
      if (!actual || actual.revision <= (record.expectedRevision ?? -1)) invalid();
      for (const key of Object.keys(record)) {
        if (['url','name','desc','latitude','longitude','floorId','rotation','scale','elevation','displayWebsite'].includes(key)
          && !Object.hasOwn(actual, key)) invalid();
      }
      saved.set(record.uuid, { ...copy(record), ...actual });
      delete saved.get(record.uuid).expectedRevision;
    }
    for (const record of operation.request.deletes) if (!removed.has(record.uuid)) invalid();
    return { ...result, models: [...saved.values()] };
  };
  const execute = async operation => {
    // A callback may synchronously retry and install the NEXT attempt's deferred.
    const { resolve, reject } = operation;
    let result;
    try {
      result = acknowledgement(operation, await commit(copy(operation.request)));
    } catch (error) {
      operation.phase = 'failed';
      operation.conflict = error?.status === 409 || error?.statusCode === 409;
      publish(operation.uuids, 'restore');
      status();
      call(onError, error, copy(operation.request));
      reject(error);
      schedule();
      return;
    }
    // Validate the whole transaction before changing any confirmed record.
    for (const record of result.models) stateFor(record.uuid).confirmed = record;
    for (const uuid of result.deleted) {
      const state = stateFor(uuid);
      state.confirmed = null;
      state.deleted = true;
    }
    remove(operation);
    publish(operation.uuids, operation.kind === 'save' ? 'saved' : 'deleted');
    status();
    resolve(true);
    schedule();
  };
  function schedule() {
    if (scheduling) { reschedule = true; return; }
    scheduling = true;
    try {
      do {
        reschedule = false;
        const blocked = new Set();
        for (const operation of [...operations]) {
          if (!operations.includes(operation)) continue;
          const overlap = [...operation.uuids].some(uuid => blocked.has(uuid));
          for (const uuid of operation.uuids) blocked.add(uuid);
          if (operation.phase !== 'queued' || overlap) continue;
          operation.phase = 'running';
          operation.request ??= requestFor(operation);
          void execute(operation);
        }
      } while (reschedule);
    } finally { scheduling = false; }
  }
  const retryOperations = failures => {
    const attempts = failures.map(operation => newAttempt(operation));
    for (const operation of failures) publish(operation.uuids, 'retry');
    status();
    schedule();
    return Promise.all(attempts).then(() => true);
  };
  const enqueue = (kind, records, uuids) => {
    const key = fingerprint([kind, [...records].sort((a, b) => a.uuid.localeCompare(b.uuid)), [...uuids].sort()]);
    // Equal content is the same intent only if no later overlapping edit exists.
    // Otherwise X -> Y -> X is three writes, not a duplicate of the first X.
    const existing = operations.find((operation, index) => operation.key === key
      && (operation.phase === 'failed' || operation.recovering
        || !operations.slice(index + 1).some(later => uuids.some(uuid => later.uuids.has(uuid)))));
    if (existing) {
      if (existing.phase === 'failed') return retryOperations([existing]);
      return existing.promise;
    }
    // Only replace never-sent snapshots for the same UUID set, without crossing an
    // overlapping group/delete operation. Running/failed requests stay immutable.
    if(coalesce===true&&kind==='save'){
      const queued=operations.findLast((operation,index)=>operation.kind==='save'&&operation.phase==='queued'&&!operation.request
        &&operation.uuids.size===uuids.length&&uuids.every(uuid=>operation.uuids.has(uuid))
        &&!operations.slice(index+1).some(later=>uuids.some(uuid=>later.uuids.has(uuid))));
      if(queued){
        queued.key=key;queued.records=new Map(records.map(record=>[record.uuid,record]));
        publish(queued.uuids,'optimistic');status();return queued.promise;
      }
    }
    const operation = {
      id: operationId(), key, kind, records: new Map(records.map(record => [record.uuid, record])),
      uuids: new Set(uuids), request: null,
    };
    const promise = newAttempt(operation);
    operations.push(operation);
    for (const uuid of uuids) stateFor(uuid);
    if (kind === 'delete') {
      // Only NEVER-SENT saves may be cancelled. A failed request may have committed.
      const cancelled = operations.filter(other => other !== operation && other.kind === 'save'
        && other.phase === 'queued' && !other.request
        && [...other.uuids].some(uuid => operation.uuids.has(uuid)));
      for (const other of cancelled) remove(other);
      for (const other of cancelled) {
        publish(other.uuids, 'restore');
        other.resolve(false);
      }
    }
    publish(operation.uuids, kind === 'save' ? 'optimistic' : 'deleting');
    status();
    schedule();
    return promise;
  };
  /** @param {readonly Model[]} models @returns {Promise<boolean>} */
  const saveBatch = models => {
    const records = recordsFrom(models);
    if (records.some(record => deleting(record.uuid))) return Promise.resolve(false);
    if (!records.length) return Promise.resolve(true);
    return enqueue('save', records, records.map(record => record.uuid));
  };
  /** @param {readonly string[]} uuids @returns {Promise<boolean>} */
  const deleteBatch = uuids => {
    if (!Array.isArray(uuids)) throw new TypeError('uuids must be an array');
    validateUuids(uuids);
    const live = uuids.filter(uuid => states.has(uuid) && !states.get(uuid).deleted);
    const shared = operations.filter(operation => operation.kind === 'delete'
      && live.some(uuid => operation.uuids.has(uuid)));
    const uncovered = live.filter(uuid => !shared.some(operation => operation.uuids.has(uuid)));
    const failed = shared.filter(operation => operation.phase === 'failed');
    const attempts = shared.filter(operation => operation.phase !== 'failed').map(operation => operation.promise);
    if (failed.length) attempts.push(retryOperations(failed));
    if (uncovered.length) attempts.push(enqueue('delete', [], uncovered));
    return Promise.all(attempts).then(results => results.every(Boolean));
  };
  /** @param {readonly Model[]} models @param {{notify?: boolean, token?: number | null}} [options] */
  const hydrate = (models, { notify = true, token } = {}) => {
    if (token != null && token !== epoch) return false;
    const records = recordsFrom(models);
    const present = new Map(records.map(record => [record.uuid, record]));
    const reconciled = new Set();
    if (token != null) {
      const conflicts = operations.filter(operation => operation.phase === 'failed' && operation.conflict
        && [...operation.uuids].every(uuid => !present.has(uuid)
          || (validRevision(present.get(uuid).revision)
            && present.get(uuid).revision >= (stateFor(uuid).confirmed?.revision ?? -1)))
        && [...operation.uuids].some(uuid => !present.has(uuid)
          || present.get(uuid).revision > (stateFor(uuid).confirmed?.revision ?? -1)));
      for (const operation of conflicts) for (const uuid of operation.uuids) reconciled.add(uuid);
      const cancelled = operations.filter(operation => operation.phase === 'queued' && !operation.request
        && [...operation.uuids].some(uuid => reconciled.has(uuid)));
      for (const operation of [...conflicts, ...cancelled]) remove(operation);
      for (const operation of cancelled) operation.resolve(false);
    }
    const changed = [];
    for (const uuid of new Set([...states.keys(), ...present.keys()])) {
      const state = stateFor(uuid);
      if (affects(uuid) || state.deleted) continue;
      const record = present.get(uuid) ?? null;
      if (record && state.confirmed && (record.revision ?? -1) < state.confirmed.revision) continue;
      state.confirmed = record;
      if (reconciled.has(uuid) && !record) state.deleted = true;
      changed.push(uuid);
    }
    publish(changed, 'hydrate', notify);
    if (reconciled.size) { status(); schedule(); }
    return true;
  };

  hydrate(initialModels, { notify: false });
  return {
    hydrate,
    reconciliationToken: () => epoch,
    snapshot,
    /** @returns {Model[]} */
    models: () => [...states.keys()].map(snapshot).filter(Boolean),
    /** @param {string} uuid @returns {number} */
    generation: uuid => states.get(uuid)?.generation ?? 0,
    /** @param {string} uuid */
    canLoad: uuid => snapshot(uuid) !== null,
    hasPending: () => operations.some(operation => operation.phase !== 'failed'),
    /** @param {string} uuid */
    hasUnsettled: uuid => affects(uuid),
    /** @param {Model} model */
    save: model => saveBatch([model]),
    saveBatch,
    /** @param {string} uuid */
    delete: uuid => deleteBatch([uuid]),
    deleteBatch,
    retry: () => retryOperations(operations.filter(operation => operation.phase === 'failed')),
  };
}
