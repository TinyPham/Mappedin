import type sql from 'mssql';
import { hashJson, ReleaseError, text, uuid } from '../releases/manifest';
import {
    buildTemplateCandidate, buildTemplatePreview, registryMode, stagingOnly, templateVersionConflict, validateFields,
    type ApplyInput, type LegacyModelOption, type PreviewInput, type SubCategoryOption, type TemplateCandidate,
    type TemplateReferences, type TemplateVersion, type ThumbnailOption, type ThumbnailReference, type ModelAssetOption,
} from './modelTemplates';

type SqlTypes = typeof import('mssql');
type StoredVersion = {
    templateId: string;
    version: number;
    documentJson: string;
    subCategoriesJson: string;
    assetId: string | null;
    assetRevision: number | null;
    assetSha256: string | null;
    note: string;
    restoredFromVersion: number | null;
    createdBy: string;
    createdAt: Date;
    previewSha256: string;
    versionSha256: string;
    requestSha256: string;
};

const envelope = { mode: registryMode, ...stagingOnly };
const versionColumns = `v.TemplateId AS templateId, v.Version AS version, v.DocumentJson AS documentJson,
    v.ThumbnailAssetId AS assetId, v.ThumbnailRevision AS assetRevision, v.ThumbnailSha256 AS assetSha256,
    v.Note AS note, v.RestoredFromVersion AS restoredFromVersion, v.CreatedBy AS createdBy, v.CreatedAt AS createdAt,
    v.PreviewSha256 AS previewSha256, v.VersionSha256 AS versionSha256, v.RequestSha256 AS requestSha256,
    (SELECT m.SubCategoryID AS id FROM dbo.PortalModelTemplateSubCategories m
        WHERE m.TemplateId=v.TemplateId AND m.Version=v.Version ORDER BY m.SubCategoryID FOR JSON PATH) AS subCategoriesJson`;

export async function assertModelTemplatesSchema(tx: sql.Transaction) {
    const [schema] = (await tx.request().query(`SELECT
        OBJECT_ID(N'dbo.PortalModelTemplateVersions', N'U') AS versions,
        OBJECT_ID(N'dbo.PortalModelTemplateSubCategories', N'U') AS memberships,
        OBJECT_ID(N'dbo.PortalAssetLibraryHeads', N'U') AS assetHeads,
        OBJECT_ID(N'dbo.PortalAssetLibraryRevisions', N'U') AS assetRevisions,
        OBJECT_ID(N'dbo.PortalAssetLibraryReviews', N'U') AS assetReviews,
        OBJECT_ID(N'dbo.PortalModelAssetHeads', N'U') AS modelHeads,
        OBJECT_ID(N'dbo.PortalModelAssetRevisions', N'U') AS modelRevisions,
        OBJECT_ID(N'dbo.PortalModelAssetReviews', N'U') AS modelReviews;`)).recordset;
    if (!schema?.versions || !schema.memberships || !schema.assetHeads || !schema.assetRevisions || !schema.assetReviews ||
        !schema.modelHeads || !schema.modelRevisions || !schema.modelReviews) {
        throw new ReleaseError(503, 'WP12_TEMPLATE_SCHEMA_REQUIRED', 'Apply WP11 asset and model asset migrations plus WP12 templates on staging.');
    }
}

function decodeVersion(row: StoredVersion): TemplateVersion {
    try {
        const fields = validateFields({
            ...JSON.parse(row.documentJson),
            subCategoryIds: JSON.parse(row.subCategoriesJson ?? '[]').map((entry: { id: number }) => entry.id),
            thumbnail: row.assetId === null ? null : { assetId: row.assetId, revision: row.assetRevision, sha256: row.assetSha256 },
        });
        const candidate: TemplateCandidate = {
            ...fields, templateId: uuid(row.templateId), version: row.version, note: text(row.note, 500, 'change note'),
            restoredFromVersion: row.restoredFromVersion,
        };
        if (hashJson(candidate) !== row.versionSha256) throw new Error('Invalid version digest.');
        return { ...candidate, createdBy: row.createdBy, createdAt: row.createdAt.toISOString(),
            previewSha256: row.previewSha256, versionSha256: row.versionSha256 };
    } catch {
        throw new ReleaseError(409, 'WP12_TEMPLATE_INTEGRITY', 'The saved template failed its integrity check.');
    }
}

function versionRequest(tx: sql.Transaction, types: SqlTypes, id: string) {
    return tx.request().input('templateId', types.UniqueIdentifier, id);
}

async function subCategoryOptions(tx: sql.Transaction, types: SqlTypes, ids?: number[]) {
    const request = tx.request();
    if (ids) request.input('subCategoryIds', types.NVarChar(types.MAX), JSON.stringify(ids));
    return (await request.query<SubCategoryOption>(`SELECT SubCategoryID AS id, CategoryID AS categoryId, SubCategoryName AS name
        FROM dbo.SubCategories ${ids ? 'WHERE SubCategoryID IN (SELECT CONVERT(int, value) FROM OPENJSON(@subCategoryIds))' : ''}
        ORDER BY SubCategoryID;`)).recordset;
}

async function legacyModelOptions(tx: sql.Transaction, types: SqlTypes, id?: number) {
    const request = tx.request();
    if (id !== undefined) request.input('legacyId', types.Int, id);
    const { recordset } = await request.query<Omit<LegacyModelOption, 'binaryStatus'>>(`
        SELECT AvailableModelsId AS id, ModelName AS name, IsActive AS active
        FROM dbo.AvailableModels ${id === undefined ? '' : 'WHERE AvailableModelsId=@legacyId'}
        ORDER BY AvailableModelsId;`);
    return recordset.map((row): LegacyModelOption => ({ ...row, binaryStatus: 'unverified' }));
}

async function thumbnailOptions(tx: sql.Transaction, types: SqlTypes, reference?: ThumbnailReference) {
    const request = tx.request();
    if (reference) request.input('assetId', types.UniqueIdentifier, reference.assetId).input('revision', types.Int, reference.revision);
    const { recordset } = await request.query<ThumbnailOption>(`
        SELECT r.AssetId AS assetId, r.Revision AS revision, r.Sha256 AS sha256, r.Label AS label
        FROM dbo.PortalAssetLibraryHeads h
        JOIN dbo.PortalAssetLibraryRevisions r ON r.AssetId=h.AssetId
        JOIN dbo.PortalAssetLibraryReviews v ON v.AssetId=r.AssetId AND v.Revision=r.Revision
        WHERE h.Kind='thumbnail' AND v.Decision='approve'
        ${reference ? 'AND r.AssetId=@assetId AND r.Revision=@revision' : ''}
        ORDER BY r.AssetId, r.Revision DESC;`);
    return recordset.map(row => ({ ...row, assetId: row.assetId.toLowerCase() }));
}

async function modelAssetOptions(tx: sql.Transaction, types: SqlTypes, reference?: ThumbnailReference) {
    const request = tx.request();
    if (reference) request.input('assetId', types.UniqueIdentifier, reference.assetId).input('revision', types.Int, reference.revision);
    const { recordset } = await request.query<ModelAssetOption>(`
        SELECT r.AssetId AS assetId, r.Revision AS revision, r.Sha256 AS sha256,
            r.Label AS label, r.Format AS format, r.OriginalFilename AS originalFilename
        FROM dbo.PortalModelAssetRevisions r
        JOIN dbo.PortalModelAssetReviews v ON v.AssetId=r.AssetId AND v.Revision=r.Revision
        WHERE v.Decision='approve' AND JSON_VALUE(r.ReportJson,'$.status')='checked'
        ${reference ? 'AND r.AssetId=@assetId AND r.Revision=@revision' : ''}
        ORDER BY r.AssetId,r.Revision DESC;`);
    return recordset.map(row => ({ ...row, assetId: row.assetId.toLowerCase() }));
}

export async function readModelTemplates(tx: sql.Transaction, types: SqlTypes) {
    const { recordset } = await tx.request().query<StoredVersion>(`
        SELECT ${versionColumns} FROM dbo.PortalModelTemplateVersions v
        WHERE v.Version=(SELECT MAX(newest.Version) FROM dbo.PortalModelTemplateVersions newest WHERE newest.TemplateId=v.TemplateId)
        ORDER BY v.TemplateId;`);
    return {
        ...envelope, templates: recordset.map(decodeVersion),
        options: {
            subCategories: await subCategoryOptions(tx, types),
            legacyModels: await legacyModelOptions(tx, types),
            thumbnails: await thumbnailOptions(tx, types),
            modelAssets: await modelAssetOptions(tx, types),
        },
    };
}

export async function readModelTemplateHistory(tx: sql.Transaction, types: SqlTypes, templateId: string) {
    const { recordset } = await versionRequest(tx, types, templateId).query<StoredVersion>(`
        SELECT ${versionColumns} FROM dbo.PortalModelTemplateVersions v WHERE v.TemplateId=@templateId ORDER BY v.Version DESC;`);
    if (!recordset.length) throw new ReleaseError(404, 'WP12_TEMPLATE_NOT_FOUND', 'The template does not exist.');
    return { ...envelope, templateId, versions: recordset.map(decodeVersion) };
}

export async function readModelTemplateVersion(tx: sql.Transaction, types: SqlTypes, templateId: string, version: number) {
    const [row] = (await versionRequest(tx, types, templateId).input('version', types.Int, version)
        .query<StoredVersion>(`SELECT ${versionColumns} FROM dbo.PortalModelTemplateVersions v
            WHERE v.TemplateId=@templateId AND v.Version=@version;`)).recordset;
    if (!row) throw new ReleaseError(404, 'PUBLICATION_TEMPLATE_NOT_FOUND', 'The template version was not found.');
    return decodeVersion(row);
}

function invalidReference(kind: string): never {
    throw new ReleaseError(409, 'WP12_TEMPLATE_REFERENCE_INVALID', `Check the selected ${kind} reference.`);
}

async function readSelectedReferences(tx: sql.Transaction, types: SqlTypes, candidate: TemplateCandidate): Promise<TemplateReferences> {
    const subCategories = candidate.subCategoryIds.length ? await subCategoryOptions(tx, types, candidate.subCategoryIds) : [];
    if (subCategories.length !== candidate.subCategoryIds.length) return invalidReference('subcategory');
    let legacyModel: LegacyModelOption | null = null;
    if (candidate.legacyAvailableModelsId !== null) {
        [legacyModel] = await legacyModelOptions(tx, types, candidate.legacyAvailableModelsId);
        if (!legacyModel) return invalidReference('legacy model');
    }
    let thumbnail: ThumbnailOption | null = null;
    if (candidate.thumbnail) {
        [thumbnail] = await thumbnailOptions(tx, types, candidate.thumbnail);
        if (thumbnail?.sha256 !== candidate.thumbnail.sha256) return invalidReference('approved thumbnail');
    }
    let modelAsset: ModelAssetOption | null = null;
    if (candidate.modelAsset) {
        [modelAsset] = await modelAssetOptions(tx, types, candidate.modelAsset);
        if (modelAsset?.sha256 !== candidate.modelAsset.sha256) return invalidReference('approved GLB/glTF model asset');
    }
    return { subCategories, legacyModel, thumbnail, modelAsset };
}

export async function previewModelTemplate(tx: sql.Transaction, types: SqlTypes, input: PreviewInput) {
    const [head] = (await versionRequest(tx, types, input.templateId).query<StoredVersion>(`
        SELECT TOP (1) ${versionColumns} FROM dbo.PortalModelTemplateVersions v
        WHERE v.TemplateId=@templateId ORDER BY v.Version DESC;`)).recordset;
    const before = head ? decodeVersion(head) : null;
    if ((before?.version ?? 0) !== input.expectedVersion) return templateVersionConflict();
    let restore: TemplateVersion | null = null;
    if (input.change.kind === 'restore' && input.change.version < input.expectedVersion) {
        const [row] = (await versionRequest(tx, types, input.templateId).input('version', types.Int, input.change.version)
            .query<StoredVersion>(`SELECT ${versionColumns} FROM dbo.PortalModelTemplateVersions v
                WHERE v.TemplateId=@templateId AND v.Version=@version;`)).recordset;
        if (row) restore = decodeVersion(row);
    }
    const candidate = buildTemplateCandidate(input, before, restore);
    return buildTemplatePreview(input, before, candidate, await readSelectedReferences(tx, types, candidate));
}

export async function applyModelTemplate(tx: sql.Transaction, types: SqlTypes, input: ApplyInput, actor: string) {
    const { idempotencyKey, previewSha256, ...proposal } = input;
    const requestSha256 = hashJson({ proposal, previewSha256, actor });
    const [saved] = (await tx.request().input('requestId', types.UniqueIdentifier, idempotencyKey).query<StoredVersion>(`
        SELECT ${versionColumns} FROM dbo.PortalModelTemplateVersions v WHERE v.RequestId=@requestId;`)).recordset;
    if (saved) {
        if (saved.requestSha256 !== requestSha256) {
            throw new ReleaseError(409, 'WP12_TEMPLATE_REQUEST_CONFLICT', 'This request ID already belongs to a different apply request.');
        }
        return { ...envelope, replayed: true, version: decodeVersion(saved) };
    }
    const preview = await previewModelTemplate(tx, types, proposal);
    if (previewSha256 !== preview.previewSha256) {
        throw new ReleaseError(409, 'WP12_TEMPLATE_PREVIEW_MISMATCH', 'The reviewed proposal or its references changed. Generate a fresh preview.');
    }
    const { candidate } = preview;
    const { templateId, version, subCategoryIds, thumbnail, note, restoredFromVersion, ...fields } = candidate;
    const createdAt = new Date();
    const inserted = await versionRequest(tx, types, templateId)
        .input('version', types.Int, version).input('expectedVersion', types.Int, input.expectedVersion)
        .input('documentJson', types.NVarChar(types.MAX), JSON.stringify(fields))
        .input('assetId', types.UniqueIdentifier, thumbnail?.assetId ?? null)
        .input('assetRevision', types.Int, thumbnail?.revision ?? null).input('assetSha256', types.Char(64), thumbnail?.sha256 ?? null)
        .input('note', types.NVarChar(500), note).input('restoredFromVersion', types.Int, restoredFromVersion)
        .input('createdBy', types.NVarChar(200), actor).input('createdAt', types.DateTime2(3), createdAt)
        .input('previewSha256', types.Char(64), previewSha256).input('versionSha256', types.Char(64), hashJson(candidate))
        .input('requestId', types.UniqueIdentifier, idempotencyKey).input('requestSha256', types.Char(64), requestSha256)
        .query(`INSERT dbo.PortalModelTemplateVersions (TemplateId, Version, DocumentJson, ThumbnailAssetId, ThumbnailRevision,
            ThumbnailSha256, Note, RestoredFromVersion, CreatedBy, CreatedAt, PreviewSha256, VersionSha256, RequestId, RequestSha256)
            SELECT @templateId, @version, @documentJson, @assetId, @assetRevision, @assetSha256, @note, @restoredFromVersion,
                @createdBy, @createdAt, @previewSha256, @versionSha256, @requestId, @requestSha256
            WHERE @expectedVersion=COALESCE((SELECT MAX(Version) FROM dbo.PortalModelTemplateVersions WHERE TemplateId=@templateId), 0);`);
    if (inserted.rowsAffected[0] !== 1) return templateVersionConflict();
    if (subCategoryIds.length) {
        await versionRequest(tx, types, templateId).input('version', types.Int, version)
            .input('subCategoryIds', types.NVarChar(types.MAX), JSON.stringify(subCategoryIds))
            .query(`INSERT dbo.PortalModelTemplateSubCategories (TemplateId, Version, SubCategoryID)
                SELECT @templateId, @version, CONVERT(int, value) FROM OPENJSON(@subCategoryIds);`);
    }
    return { ...envelope, replayed: false, version: { ...candidate, createdBy: actor,
        createdAt: createdAt.toISOString(), previewSha256, versionSha256: hashJson(candidate) } };
}
