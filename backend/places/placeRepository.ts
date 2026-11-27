import type sql from 'mssql';
import {permitsPortalDatabase,portalDatabaseIdentityQuery} from '../portalV3/databasePolicy';

// WP03 is a staging-only, read-only compatibility boundary. The legacy tables
// remain the single write authority until release-scoped publishing exists.
const LEGACY_SOURCE = 'legacy-import:v1';

export class PlaceReadError extends Error {
    constructor(public status: number, public code: string, message: string, public details?: unknown) {
        super(message);
    }
}

export function validateSourceScope(sourceKey: unknown): string {
    if (sourceKey !== LEGACY_SOURCE) {
        throw new PlaceReadError(400, 'SOURCE_SCOPE_REQUIRED', 'Explicit sourceKey=legacy-import:v1 is required for WP03 staging reads.');
    }
    return sourceKey;
}

export function validatePlaceId(placeId: unknown): string {
    if (typeof placeId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(placeId)) {
        throw new PlaceReadError(400, 'INVALID_PLACE_ID', 'A stable PlaceId UUID is required.');
    }
    return placeId;
}

export function compareLegacyShadow(values: {
    contentJson: string; sourceJson: string;
    assignmentsJson: string; sourceAssignmentsJson: string | null;
    binding: { sourceAreaListId: number; sourceMappedinId: string | null; sourceFloorKey: string | null };
    source: { areaListId: number; mappedinId: string | null; floorKey: string | null };
}): string[] {
    const mismatches: string[] = [];
    if (JSON.stringify(JSON.parse(values.contentJson)) !== JSON.stringify(JSON.parse(values.sourceJson))) {
        mismatches.push('content');
    }
    // A correlated FOR JSON subquery may be returned as SQL NULL for no rows.
    // In that case the live legacy classification is the empty assignment set.
    const sorted = (value: string | null) => {
        const assignments = value === null ? [] : JSON.parse(value);
        if (!Array.isArray(assignments)) return { invalid: true };
        return assignments.sort((a, b) =>
            a.AssignmentID - b.AssignmentID || a.SubCategoryID - b.SubCategoryID);
    };
    if (JSON.stringify(sorted(values.assignmentsJson)) !== JSON.stringify(sorted(values.sourceAssignmentsJson))) {
        mismatches.push('classification');
    }
    const binding = values.binding;
    const source = values.source;
    if (binding.sourceAreaListId !== source.areaListId ||
        (binding.sourceMappedinId ?? null) !== (source.mappedinId ?? null) ||
        (binding.sourceFloorKey ?? null) !== (source.floorKey?.trim() || null)) {
        mismatches.push('geometry');
    }
    return mismatches;
}

export async function assertStaging(db: sql.ConnectionPool, types: typeof import('mssql')) {
    const status = (await db.request().query(
        portalDatabaseIdentityQuery().replace(' AS db,',' AS databaseName, ').replace(' AS id,',' AS databaseId, ')
    )).recordset[0];
    if (!(await permitsPortalDatabase(db, status && {db:status.databaseName,id:status.databaseId,sourceId:status.sourceId,stagingId:status.stagingId}))) {
        throw new PlaceReadError(503, 'STAGING_ONLY', 'WP03 preview is disabled outside the independent staging database.');
    }
}

async function findByPlaceId(db: sql.ConnectionPool, types: typeof import('mssql'), placeId: string, sourceKey: string) {
    const rows = (await db.request()
        .input('placeId', types.UniqueIdentifier, placeId)
        .input('sourceKey', types.NVarChar(150), sourceKey)
        .query(`
            SELECT p.PlaceId,p.LegacyAreaListID,p.IdentityKind,p.Lifecycle,
                   s.SourceArtifactId,s.SourceKey,s.SourceKind,s.IsPublished,
                   g.SourceAreaListID,g.SourceMappedinID,g.VersionNo AS GeometryVersion,
                   g.FloorId, f.LegacyFloorKey AS SourceFloorKey,
                   c.ContentJson,c.VersionNo AS ContentVersion,
                   k.AssignmentsJson,k.VersionNo AS ClassificationVersion,
                   a.AreaListID AS LegacyAreaIdNow,a.MappedinID AS LegacyMappedinNow,
                   NULLIF(LTRIM(RTRIM(a.FloorID)),N'') AS LegacyFloorNow,
                   (SELECT a.AreaListID,a.MappedinID,a.Name,a.VN,a.EN,a.ZH,a.JA,a.KO,a.FloorID,
                           i.InformationVI,i.InformationEN,i.InformationZH,i.InformationJA,i.InformationKO,
                           i.UIImageUrl,i.MappedinImageUrl,i.RunUrl,i.Phone,i.OpeningHours,
                           i.LocationDetail_VN,i.LocationDetail_EN,i.LocationDetail_ZH,
                           i.LocationDetail_JA,i.LocationDetail_KO
                    FOR JSON PATH,WITHOUT_ARRAY_WRAPPER,INCLUDE_NULL_VALUES) AS LegacySourceJson,
                   COALESCE((SELECT ac.AssignmentID,ac.SubCategoryID FROM dbo.AreaCategory ac
                    WHERE ac.AreaListID=p.LegacyAreaListID
                    ORDER BY ac.AssignmentID,ac.SubCategoryID FOR JSON PATH),N'[]') AS LegacyAssignmentsJson
            FROM dbo.PortalPlaceRegistry p
            JOIN dbo.PortalGeometryBindingVersions g ON g.PlaceId=p.PlaceId AND g.IsCurrent=1
               AND g.VersionNo=1 AND g.ReleaseState=N'published'
            JOIN dbo.PortalSourceArtifacts s ON s.SourceArtifactId=g.SourceArtifactId
               AND s.SourceKey=@sourceKey AND s.IsPublished=1
            JOIN dbo.PortalPlaceContentVersions c ON c.PlaceId=p.PlaceId
               AND c.SourceArtifactId=s.SourceArtifactId AND c.VersionNo=1 AND c.ReleaseState=N'published'
            JOIN dbo.PortalPlaceClassificationVersions k ON k.PlaceId=p.PlaceId
               AND k.SourceArtifactId=s.SourceArtifactId AND k.VersionNo=1 AND k.ReleaseState=N'published'
            LEFT JOIN dbo.PortalFloorRegistry f ON f.FloorId=g.FloorId
            LEFT JOIN dbo.AreaList a ON a.AreaListID=p.LegacyAreaListID
            LEFT JOIN dbo.AreaInformation i ON i.AreaListID=a.AreaListID
            WHERE p.PlaceId=@placeId
        `)).recordset;
    if (!rows.length) throw new PlaceReadError(404, 'PLACE_NOT_FOUND', 'No published PlaceId exists for the selected source artifact.');
    if (rows.length !== 1) throw new PlaceReadError(409, 'AMBIGUOUS_INFORMATION', 'Multiple source information rows found.');
    const row = rows[0];
    const mismatch = compareLegacyShadow({
        contentJson: row.ContentJson, sourceJson: row.LegacySourceJson,
        assignmentsJson: row.AssignmentsJson, sourceAssignmentsJson: row.LegacyAssignmentsJson,
        binding: { sourceAreaListId: row.SourceAreaListID, sourceMappedinId: row.SourceMappedinID, sourceFloorKey: row.SourceFloorKey },
        source: { areaListId: row.LegacyAreaIdNow, mappedinId: row.LegacyMappedinNow, floorKey: row.LegacyFloorNow }
    });
    if (mismatch.length) {
        throw new PlaceReadError(409, 'SOURCE_SNAPSHOT_DRIFT', 'Staging shadow snapshot differs from the authoritative legacy reader.',
            { placeId, mismatchedSections: mismatch });
    }
    return {
        placeId: row.PlaceId, identityKind: row.IdentityKind, lifecycle: row.Lifecycle,
        editable: false, // Migration preview; never make legacy_unknown writable via PlaceId.
        source: { sourceKey: row.SourceKey, sourceArtifactId: row.SourceArtifactId, sourceKind: row.SourceKind },
        legacy: { areaListId: row.LegacyAreaListID, mappedinId: row.SourceMappedinID },
        geometry: { version: row.GeometryVersion, mappedinId: row.SourceMappedinID,
            floorId: row.FloorId, sourceFloorKey: row.SourceFloorKey },
        content: JSON.parse(row.ContentJson), contentVersion: row.ContentVersion,
        categoryAssignments: JSON.parse(row.AssignmentsJson), classificationVersion: row.ClassificationVersion,
        shadowMatch: true
    };
}

export async function getPublishedPlace(db: sql.ConnectionPool, types: typeof import('mssql'), placeId: unknown, sourceKey: unknown) {
    const id = validatePlaceId(placeId);
    const scope = validateSourceScope(sourceKey);
    await assertStaging(db, types);
    return findByPlaceId(db, types, id, scope);
}

export async function resolveLegacyMappedin(db: sql.ConnectionPool, types: typeof import('mssql'), mappedinId: unknown, sourceKey: unknown) {
    const scope = validateSourceScope(sourceKey);
    if (typeof mappedinId !== 'string' || !mappedinId.trim() || mappedinId.length > 100) {
        throw new PlaceReadError(400, 'INVALID_MAPPEDIN_ID', 'Mappedin ID is required.');
    }
    await assertStaging(db, types);
    const matches = (await db.request().input('sourceKey', types.NVarChar(150), scope)
        .input('mappedinId', types.NVarChar(100), mappedinId).query(`
            SELECT DISTINCT p.PlaceId
            FROM dbo.PortalPlaceRegistry p
            JOIN dbo.PortalGeometryBindingVersions g ON g.PlaceId=p.PlaceId AND g.IsCurrent=1
            JOIN dbo.PortalSourceArtifacts s ON s.SourceArtifactId=g.SourceArtifactId
            WHERE g.SourceMappedinID=@mappedinId AND s.SourceKey=@sourceKey AND s.IsPublished=1
        `)).recordset;
    if (!matches.length) throw new PlaceReadError(404, 'LEGACY_ID_NOT_FOUND', 'Legacy Mappedin ID was not found in this source artifact.');
    if (matches.length !== 1) {
        throw new PlaceReadError(409, 'DUPLICATE_SOURCE_ID', 'Source Mappedin ID resolves to multiple stable PlaceIds.',
            { mappedinId, sourceKey: scope, candidatePlaceIds: matches.map(m => m.PlaceId) });
    }
    return findByPlaceId(db, types, matches[0].PlaceId, scope);
}

export async function listPublishedFloors(db: sql.ConnectionPool, types: typeof import('mssql'), sourceKey: unknown) {
    const scope = validateSourceScope(sourceKey);
    await assertStaging(db, types);
    const rows = (await db.request().input('sourceKey', types.NVarChar(150), scope).query(`
        SELECT f.FloorId,f.LegacyFloorKey,f.Lifecycle,b.SourceFloorKey,b.VersionNo,
               s.SourceArtifactId,s.SourceKind
        FROM dbo.PortalFloorRegistry f
        JOIN dbo.PortalFloorBindingVersions b ON b.FloorId=f.FloorId
           AND b.VersionNo=1 AND b.ReleaseState=N'published'
        JOIN dbo.PortalSourceArtifacts s ON s.SourceArtifactId=b.SourceArtifactId
        WHERE s.SourceKey=@sourceKey AND s.IsPublished=1
        ORDER BY f.LegacyFloorKey
    `)).recordset;
    return { sourceKey: scope, floors: rows.map(row => ({
        floorId: row.FloorId, legacyFloorKey: row.LegacyFloorKey, lifecycle: row.Lifecycle,
        binding: { sourceArtifactId: row.SourceArtifactId, sourceFloorKey: row.SourceFloorKey,
            sourceKind: row.SourceKind, version: row.VersionNo }
    })) };
}
