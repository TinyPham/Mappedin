import { exactKeys, hashJson, ReleaseError, uuid } from '../releases/manifest';
import { compareRuntimeConfigs, runtimeConfigBoundary, validateRuntimeConfigData, type RuntimeConfigData } from './runtimeConfig';

export type RuntimeConfigDraftState = { revision: number; data: RuntimeConfigData };
export type RuntimeConfigDraftProposal = { expectedRevision: number } &
    ({ data: RuntimeConfigData; restoreRevision?: never } | { restoreRevision: number; data?: never });

export function emptyRuntimeConfigData(): RuntimeConfigData {
    return { schemaVersion: 1, site: {}, kiosk: {} };
}

export function validateRuntimeConfigDraftProposal(value: unknown): RuntimeConfigDraftProposal {
    exactKeys(value, ['expectedRevision', 'data', 'restoreRevision']);
    const input = value as Record<string, unknown>;
    const { expectedRevision, restoreRevision } = input;
    if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) ||
        expectedRevision < 0 || expectedRevision >= 2147483647) {
        throw new ReleaseError(400, 'INVALID_RUNTIME_CONFIG_REVISION', 'A valid expectedRevision is required.');
    }
    const hasData = Object.prototype.hasOwnProperty.call(input, 'data');
    const hasRestore = Object.prototype.hasOwnProperty.call(input, 'restoreRevision');
    if (hasData === hasRestore) {
        throw new ReleaseError(400, 'INVALID_INPUT', 'Provide either typed configuration data or a restoreRevision.');
    }
    if (hasRestore) {
        if (typeof restoreRevision !== 'number' || !Number.isInteger(restoreRevision) ||
            restoreRevision < 0 || restoreRevision >= expectedRevision) {
            throw new ReleaseError(400, 'INVALID_RUNTIME_CONFIG_REVISION', 'Select a revision older than expectedRevision.');
        }
        return { expectedRevision, restoreRevision };
    }
    return { expectedRevision, data: validateRuntimeConfigData(input.data) };
}

export function validateRuntimeConfigDraftApply(value: unknown) {
    exactKeys(value, ['expectedRevision', 'data', 'restoreRevision', 'digest', 'idempotencyKey']);
    const { digest, idempotencyKey, ...proposal } = value as Record<string, unknown>;
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) {
        throw new ReleaseError(400, 'INVALID_RUNTIME_CONFIG_DIGEST', 'A reviewed draft digest is required.');
    }
    return { proposal: validateRuntimeConfigDraftProposal(proposal), digest, idempotencyKey: uuid(idempotencyKey) };
}

export function runtimeConfigRevisionConflict() {
    return new ReleaseError(409, 'RUNTIME_CONFIG_CONFLICT', 'The runtime configuration draft changed. Reload it and review your proposal.');
}

export function projectRuntimeConfigDraft(state: RuntimeConfigDraftState, data: RuntimeConfigData, restoreRevision: number | null) {
    const previousDataSha256 = hashJson(state.data);
    if (restoreRevision === null && previousDataSha256 === hashJson(data)) {
        throw new ReleaseError(409, 'RUNTIME_CONFIG_NO_CHANGES', 'The proposal matches the saved draft.');
    }
    const review = {
        ...runtimeConfigBoundary,
        expectedRevision: state.revision,
        restoreRevision,
        data,
        result: compareRuntimeConfigs(state.data, data)
    };
    return { ...review, digest: hashJson({ kind: 'runtime-config-draft', previousDataSha256, review }) };
}
