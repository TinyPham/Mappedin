import type sql from 'mssql';
import { PlaceReadError, validateSourceScope, assertStaging } from './placeRepository';

// This inventory reads the existing, curated legacy content and classification.
// It is not a release-scoped public reader, a data-cleanup job or a second writer.
export function validatePlaceListQuery(query: Record<string, unknown>) {
    const sourceKey = validateSourceScope(query.sourceKey);
    function text(key: string, max: number) {
        const value = query[key];
        if (value === undefined) return '';
        if (typeof value !== 'string' || value.length > max) {
            throw new PlaceReadError(400, 'INVALID_LIST_FILTER', `Invalid ${key} filter.`);
        }
        return value.trim();
    }
    function integer(key: string, fallback: number, max: number) {
        const value = query[key];
        if (value === undefined) return fallback;
        if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value) || Number(value) > max) {
            throw new PlaceReadError(400, 'INVALID_PAGINATION', `Invalid ${key}.`);
        }
        return Number(value);
    }
    const q = text('q', 200);
    const floor = text('floor', 100);
    const category = text('category', 20);
    const identityKind = text('identityKind', 24);
    const lifecycle = text('lifecycle', 20);
    if ((identityKind && !['legacy_unknown', 'physical', 'service'].includes(identityKind)) ||
        (lifecycle && !['published', 'draft', 'retired'].includes(lifecycle)) ||
        (category && category !== '__none__' && (!/^[1-9]\d*$/.test(category) || Number(category) > 2147483647))) {
        throw new PlaceReadError(400, 'INVALID_LIST_FILTER', 'Unsupported inventory filter.');
    }
    return { sourceKey, page: integer('page', 1, 1000000), pageSize: integer('pageSize', 25, 100),
        q, floor, category, identityKind, lifecycle };
}

export async function listPlaceInventory(db: sql.ConnectionPool, types: typeof import('mssql'), query: Record<string, unknown>) {
    const filters = validatePlaceListQuery(query);
    await assertStaging(db, types);
    const from = `FROM dbo.PortalPlaceRegistry p
        JOIN dbo.PortalGeometryBindingVersions g ON g.PlaceId=p.PlaceId
            AND g.IsCurrent=1 AND g.VersionNo=1 AND g.ReleaseState=N'published'
        JOIN dbo.PortalSourceArtifacts s ON s.SourceArtifactId=g.SourceArtifactId
            AND s.SourceKey=@sourceKey AND s.IsPublished=1
        LEFT JOIN dbo.AreaList a ON a.AreaListID=p.LegacyAreaListID
        LEFT JOIN dbo.PortalFloorRegistry f ON f.LegacyFloorKey=NULLIF(LTRIM(RTRIM(a.FloorID)),N'')`;
    const where = `WHERE (@search IS NULL OR a.VN LIKE @search ESCAPE N'~' OR a.Name LIKE @search ESCAPE N'~'
        OR a.EN LIKE @search ESCAPE N'~' OR a.ZH LIKE @search ESCAPE N'~'
        OR a.JA LIKE @search ESCAPE N'~' OR a.KO LIKE @search ESCAPE N'~'
        OR a.MappedinID LIKE @search ESCAPE N'~' OR CONVERT(nvarchar(36),p.PlaceId) LIKE @search ESCAPE N'~'
        OR CONVERT(nvarchar(20),p.LegacyAreaListID) LIKE @search ESCAPE N'~')
        AND (@floor=N'' OR (@floor=N'__none__' AND NULLIF(LTRIM(RTRIM(a.FloorID)),N'') IS NULL)
            OR NULLIF(LTRIM(RTRIM(a.FloorID)),N'')=@floor)
        AND (@identityKind=N'' OR p.IdentityKind=@identityKind)
        AND (@lifecycle=N'' OR p.Lifecycle=@lifecycle)
        AND (@category=N'' OR (@category=N'__none__' AND NOT EXISTS(
                SELECT 1 FROM dbo.AreaCategory ac WHERE ac.AreaListID=p.LegacyAreaListID))
            OR EXISTS(SELECT 1 FROM dbo.AreaCategory ac
                WHERE ac.AreaListID=p.LegacyAreaListID AND ac.SubCategoryID=@categoryId))`;
    const escapedSearch = filters.q.replace(/[~%_\[]/g, '~$&');
    const result = await db.request()
        .input('sourceKey', types.NVarChar(150), filters.sourceKey)
        .input('search', types.NVarChar(402), filters.q ? `%${escapedSearch}%` : null)
        .input('floor', types.NVarChar(100), filters.floor)
        .input('category', types.NVarChar(20), filters.category)
        .input('categoryId', types.Int, filters.category && filters.category !== '__none__' ? Number(filters.category) : null)
        .input('identityKind', types.NVarChar(24), filters.identityKind)
        .input('lifecycle', types.NVarChar(20), filters.lifecycle)
        .input('offset', types.Int, (filters.page - 1) * filters.pageSize)
        .input('pageSize', types.Int, filters.pageSize)
        .query(`SELECT COUNT(*) AS Total ${from} ${where};
            SELECT p.PlaceId,p.LegacyAreaListID AS AreaListID,p.IdentityKind,p.Lifecycle,
                a.MappedinID,a.VN AS NameVi,a.Name AS NameSource,a.EN AS NameEn,
                a.ZH AS NameZh,a.JA AS NameJa,a.KO AS NameKo,
                f.FloorId AS StableFloorId,NULLIF(LTRIM(RTRIM(a.FloorID)),N'') AS SourceFloorKey,
                (SELECT ac.SubCategoryID FROM dbo.AreaCategory ac WHERE ac.AreaListID=p.LegacyAreaListID
                    ORDER BY ac.AssignmentID,ac.SubCategoryID FOR JSON PATH) AS CategoryJson
            ${from} ${where}
            ORDER BY p.LegacyAreaListID,p.PlaceId OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY;
            SELECT DISTINCT NULLIF(LTRIM(RTRIM(a.FloorID)),N'') AS FloorKey ${from}
                WHERE NULLIF(LTRIM(RTRIM(a.FloorID)),N'') IS NOT NULL ORDER BY FloorKey;`);
    const records = result.recordsets as sql.IRecordSet<any>[];
    return {
        sourceKey: filters.sourceKey, readMode: 'legacy-authoritative', editable: false,
        page: filters.page, pageSize: filters.pageSize, total: Number(records[0][0].Total),
        items: records[1].map(row => {
            const categoryIds = [...new Set<number>((JSON.parse(row.CategoryJson || '[]') as {SubCategoryID: number}[])
                .map(assignment => Number(assignment.SubCategoryID)))];
            return {
                placeId: row.PlaceId, areaListId: row.AreaListID, mappedinId: row.MappedinID ?? null,
                name: row.NameVi?.trim() || row.NameSource?.trim() || row.NameEn?.trim() || null,
                names: {vn: row.NameVi ?? null, en: row.NameEn ?? null, zh: row.NameZh ?? null,
                    ja: row.NameJa ?? null, ko: row.NameKo ?? null},
                floor: {floorId: row.StableFloorId ?? null, sourceFloorKey: row.SourceFloorKey ?? null},
                identityKind: row.IdentityKind, lifecycle: row.Lifecycle,
                categoryIds, categoryState: categoryIds.length ? 'assigned' : 'optional'
            };
        }),
        floorKeys: records[2].map(row => row.FloorKey)
    };
}
