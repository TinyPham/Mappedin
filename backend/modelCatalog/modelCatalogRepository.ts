import sql from 'mssql';
import { assertPortalReleaseDatabase } from '../releases/manifestRepository';
import { buildModelCatalog, type CatalogRow, type InstanceRow } from './modelCatalog';

export async function readModelCatalog(pool: sql.ConnectionPool) {
    const tx = pool.transaction();
    await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);
    let catalogRows: CatalogRow[];
    let instanceRows: InstanceRow[];
    try {
        await assertPortalReleaseDatabase(tx);
        const { recordsets } = await tx.request().query<[CatalogRow, InstanceRow]>(`
            SELECT [AvailableModelsId] AS id, [ModelName] AS name, [FileName] AS fileName,
                [Thumbnail] AS thumbnail, [IsActive] AS active,
                [DefaultScaleX] AS scaleX, [DefaultScaleY] AS scaleY, [DefaultScaleZ] AS scaleZ,
                [DefaultRotationX] AS rotationX, [DefaultRotationY] AS rotationY, [DefaultRotationZ] AS rotationZ
            FROM [dbo].[AvailableModels]
            ORDER BY [AvailableModelsId];

            SELECT [UUID] AS uuid, [ModelName] AS name, [ModelURL] AS modelUrl,
                [IsActive] AS active, [DisplayWebsite] AS displayWebsite, [FloorId] AS floorId,
                [Latitude] AS latitude, [Longitude] AS longitude, [Elevation] AS elevation,
                [ScaleX] AS scaleX, [ScaleY] AS scaleY, [ScaleZ] AS scaleZ,
                [RotationX] AS rotationX, [RotationY] AS rotationY, [RotationZ] AS rotationZ
            FROM [dbo].[Models3D]
            WHERE [IsDeleted] = 0
            ORDER BY [Model3DID];`);
        [catalogRows, instanceRows] = recordsets;
        await tx.commit();
    } catch (error) {
        await tx.rollback().catch(() => {});
        throw error;
    }
    return buildModelCatalog(catalogRows, instanceRows);
}
