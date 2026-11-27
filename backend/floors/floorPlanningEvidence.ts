import type sql from 'mssql';

type CuratedFloorEvidence = {
    floorId: string;
    legacyFloorKey: string;
    lifecycle: string;
    bindingSourceFloorKey: string | null;
    bindingState: 'bound' | 'missing' | 'ambiguous';
    translationCount: number;
    placeCount: number;
    modelCount: number;
    kioskCount: number;
    assetCount: number;
};

type FloorEvidenceRecord = Omit<CuratedFloorEvidence, 'bindingSourceFloorKey' | 'bindingState'> & {
    candidateKey: string | null;
    bindingCount: number | null;
    keyUseCount: number | null;
};

export async function readCuratedFloorEvidence(
    tx: sql.Transaction, types: typeof import('mssql')
): Promise<CuratedFloorEvidence[]> {
    // Metadata counts are stored rows matched by the WP03 legacy key, including inactive
    // and soft-deleted references. Place counts use the scoped geometry's registry FloorId.
    const { recordset } = await tx.request()
        .input('sourceKey', types.NVarChar(150), 'legacy-import:v1')
        .input('version', types.Int, 1)
        .input('published', types.NVarChar(20), 'published')
        .query<FloorEvidenceRecord>(`
            WITH LegacySource AS (
                SELECT s.SourceArtifactId
                FROM dbo.PortalSourceArtifacts s
                WHERE s.SourceKey COLLATE Latin1_General_100_BIN2 = @sourceKey
                  AND DATALENGTH(s.SourceKey) = DATALENGTH(@sourceKey)
                  AND s.IsPublished = 1
            ), ScopedBindings AS (
                SELECT b.FloorId, b.SourceFloorKey,
                       COUNT(*) OVER (PARTITION BY LTRIM(RTRIM(b.SourceFloorKey))) AS keyUseCount
                FROM dbo.PortalFloorBindingVersions b
                JOIN LegacySource s ON s.SourceArtifactId = b.SourceArtifactId
                WHERE b.VersionNo = @version AND b.ReleaseState = @published
            ), FloorBindings AS (
                SELECT FloorId, COUNT(*) AS bindingCount, MAX(SourceFloorKey) AS candidateKey,
                       MAX(keyUseCount) AS keyUseCount
                FROM ScopedBindings
                GROUP BY FloorId
            ), PlaceCounts AS (
                SELECT g.FloorId, COUNT(DISTINCT g.PlaceId) AS placeCount
                FROM dbo.PortalGeometryBindingVersions g
                JOIN LegacySource s ON s.SourceArtifactId = g.SourceArtifactId
                WHERE g.VersionNo = @version AND g.ReleaseState = @published AND g.IsCurrent = 1
                  AND g.FloorId IS NOT NULL
                GROUP BY g.FloorId
            )
            SELECT f.FloorId AS floorId, f.LegacyFloorKey AS legacyFloorKey, f.Lifecycle AS lifecycle,
                   b.bindingCount, b.candidateKey, b.keyUseCount,
                   (SELECT COUNT(*) FROM dbo.Translation_Floors r
                    WHERE NULLIF(LTRIM(RTRIM(r.MappedinId)), N'') = f.LegacyFloorKey) AS translationCount,
                   COALESCE(p.placeCount, 0) AS placeCount,
                   (SELECT COUNT(*) FROM dbo.Models3D r
                    WHERE NULLIF(LTRIM(RTRIM(r.FloorId)), N'') = f.LegacyFloorKey) AS modelCount,
                   (SELECT COUNT(*) FROM dbo.KioskDevices r
                    WHERE NULLIF(LTRIM(RTRIM(r.FloorId)), N'') = f.LegacyFloorKey) AS kioskCount,
                   (SELECT COUNT(*) FROM dbo.LocationAsset r
                    WHERE NULLIF(LTRIM(RTRIM(r.FloorId)), N'') = f.LegacyFloorKey) AS assetCount
            FROM dbo.PortalFloorRegistry f
            LEFT JOIN FloorBindings b ON b.FloorId = f.FloorId
            LEFT JOIN PlaceCounts p ON p.FloorId = f.FloorId
            ORDER BY f.LegacyFloorKey;
        `);

    return recordset.map(({ candidateKey, bindingCount, keyUseCount, placeCount, ...floor }) => {
        let bindingState: CuratedFloorEvidence['bindingState'] = 'missing';
        if (bindingCount > 1 || (candidateKey?.trim() && keyUseCount > 1)) {
            bindingState = 'ambiguous';
        } else if (bindingCount === 1 && candidateKey?.trim()) {
            bindingState = 'bound';
        }
        return {
            ...floor,
            bindingState,
            bindingSourceFloorKey: bindingState === 'bound' ? candidateKey : null,
            placeCount: bindingState === 'bound' ? placeCount : 0
        };
    });
}
