import { exactKeys, hashJson, ReleaseError, text, uuid } from '../releases/manifest';

export const registryMode = 'staging-model-templates';
export const previewMode = 'staging-model-templates-preview';
export const stagingOnly = { publishAllowed: false, publicRuntimeAllowed: false } as const;

const units = ['mm', 'cm', 'm', 'in', 'ft'] as const;
const axes = ['X', 'Y', 'Z'] as const;
const maxInt = 2147483647;

export type ThumbnailReference = { assetId: string; revision: number; sha256: string };
export type TemplateFields = {
    name: string;
    group: string;
    subCategoryIds: number[];
    unit: typeof units[number];
    upAxis: typeof axes[number];
    defaultScale: [number, number, number];
    legacyAvailableModelsId: number | null;
    thumbnail: ThumbnailReference | null;
    modelAsset?: ThumbnailReference | null;
};
export type TemplateCandidate = TemplateFields & {
    templateId: string;
    version: number;
    note: string;
    restoredFromVersion: number | null;
};
export type TemplateVersion = TemplateCandidate & { createdBy: string; createdAt: string; previewSha256: string; versionSha256: string };

type TemplateChange = ({ kind: 'upsert' } & TemplateFields & { note: string })
    | { kind: 'restore'; version: number; note: string };

export type PreviewInput = { templateId: string; expectedVersion: number; change: TemplateChange };
export type ApplyInput = PreviewInput & { previewSha256: string; idempotencyKey: string };
export type SubCategoryOption = { id: number; categoryId: number; name: string };
export type LegacyModelOption = { id: number; name: string; active: boolean | null; binaryStatus: 'unverified' };
export type ThumbnailOption = ThumbnailReference & { label: string };
export type ModelAssetOption = ThumbnailReference & { label: string; format: 'glb' | 'gltf'; originalFilename: string };
export type TemplateReferences = {
    subCategories: SubCategoryOption[];
    legacyModel: LegacyModelOption | null;
    thumbnail: ThumbnailOption | null;
    modelAsset?: ModelAssetOption | null;
};

function invalid(field: string): never {
    throw new ReleaseError(400, 'WP12_TEMPLATE_INVALID_INPUT', `Invalid ${field}.`);
}

function integer(value: unknown, minimum: number, field: string) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maxInt) {
        return invalid(field);
    }
    return value;
}

function digest(value: unknown, field: string) {
    if (typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) return invalid(field);
    return value.toLowerCase();
}

export function validateFields(input: Record<string, unknown>): TemplateFields {
    const { name, group, subCategoryIds, unit, upAxis, defaultScale, legacyAvailableModelsId, thumbnail } = input;
    if (!Array.isArray(subCategoryIds)) return invalid('subCategoryIds');
    const ids = subCategoryIds.map(id => integer(id, 1, 'SubCategoryID'));
    if (new Set(ids).size !== ids.length) return invalid('duplicate SubCategoryID');
    if (!(units as readonly unknown[]).includes(unit)) return invalid('unit');
    if (!(axes as readonly unknown[]).includes(upAxis)) return invalid('upAxis');
    if (!Array.isArray(defaultScale) || defaultScale.length !== 3 ||
        defaultScale.some(value => typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
        return invalid('defaultScale');
    }
    let thumbnailRef: ThumbnailReference | null = null;
    if (thumbnail != null) {
        exactKeys(thumbnail, ['assetId', 'revision', 'sha256']);
        const ref = thumbnail as Record<string, unknown>;
        thumbnailRef = {
            assetId: uuid(ref.assetId),
            revision: integer(ref.revision, 1, 'thumbnail revision'),
            sha256: digest(ref.sha256, 'thumbnail sha256'),
        };
    }
    let modelAssetRef: ThumbnailReference | null = null;
    if (input.modelAsset != null) {
        exactKeys(input.modelAsset, ['assetId', 'revision', 'sha256']);
        const ref = input.modelAsset as Record<string, unknown>;
        modelAssetRef = {
            assetId: uuid(ref.assetId),
            revision: integer(ref.revision, 1, 'model revision'),
            sha256: digest(ref.sha256, 'model sha256'),
        };
    }
    return {
        name: text(name, 160, 'template name'), group: text(group, 160, 'template group'),
        subCategoryIds: ids.sort((a, b) => a - b),
        unit: unit as TemplateFields['unit'], upAxis: upAxis as TemplateFields['upAxis'],
        defaultScale: [...defaultScale] as TemplateFields['defaultScale'],
        legacyAvailableModelsId: legacyAvailableModelsId == null ? null : integer(legacyAvailableModelsId, 1, 'AvailableModelsId'),
        thumbnail: thumbnailRef,
        ...(Object.prototype.hasOwnProperty.call(input, 'modelAsset') ? { modelAsset: modelAssetRef } : {}),
    };
}

export function validateTemplatePreview(input: unknown): PreviewInput {
    exactKeys(input, ['templateId', 'expectedVersion', 'change']);
    const body = input as Record<string, unknown>;
    const templateId = uuid(body.templateId);
    const expectedVersion = integer(body.expectedVersion, 0, 'expectedVersion');
    const detail = body.change as Record<string, unknown>;
    if (detail?.kind === 'restore') {
        exactKeys(detail, ['kind', 'version', 'note']);
        return {
            templateId, expectedVersion,
            change: { kind: 'restore', version: integer(detail.version, 1, 'restore version'), note: text(detail.note, 500, 'change note') },
        };
    }
    exactKeys(detail, ['kind', 'name', 'group', 'subCategoryIds', 'unit', 'upAxis', 'defaultScale', 'legacyAvailableModelsId', 'thumbnail', 'modelAsset', 'note']);
    if (detail.kind !== 'upsert') return invalid('change kind');
    return {
        templateId, expectedVersion,
        change: { kind: 'upsert', ...validateFields(detail), note: text(detail.note, 500, 'change note') },
    };
}

export function validateTemplateApply(input: unknown): ApplyInput {
    exactKeys(input, ['templateId', 'expectedVersion', 'change', 'previewSha256', 'idempotencyKey']);
    const { previewSha256, idempotencyKey, ...preview } = input as Record<string, unknown>;
    return {
        ...validateTemplatePreview(preview),
        previewSha256: digest(previewSha256, 'previewSha256'),
        idempotencyKey: uuid(idempotencyKey),
    };
}

export function templateVersionConflict(): never {
    throw new ReleaseError(409, 'WP12_TEMPLATE_VERSION_CONFLICT', 'The current template version changed. Reload and review again.');
}

export function buildTemplateCandidate(input: PreviewInput, before: TemplateVersion | null, restore: TemplateVersion | null): TemplateCandidate {
    if ((before?.version ?? 0) !== input.expectedVersion) return templateVersionConflict();
    if (input.expectedVersion === maxInt) {
        throw new ReleaseError(409, 'WP12_TEMPLATE_VERSION_LIMIT', 'This template reached its version limit.');
    }
    const { change } = input;
    const fields = change.kind === 'restore' ? restore : change;
    if (!fields || (change.kind === 'restore' && change.version >= input.expectedVersion)) {
        throw new ReleaseError(409, 'WP12_TEMPLATE_RESTORE_INVALID', 'Choose an earlier version of this template.');
    }
    return {
        ...validateFields(fields), templateId: input.templateId, version: input.expectedVersion + 1, note: change.note,
        restoredFromVersion: restore?.version ?? null,
    };
}

export function buildTemplatePreview(input: PreviewInput, before: TemplateVersion | null, candidate: TemplateCandidate, references: TemplateReferences) {
    const preview = { mode: previewMode, ...stagingOnly, expectedVersion: input.expectedVersion, before, candidate, references };
    return { ...preview, previewSha256: hashJson({ input, preview }) };
}
