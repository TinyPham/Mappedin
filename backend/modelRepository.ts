import type sql from 'mssql';
import { measureDbRead } from './dbDiagnostics';

import { commitLegacyModels, mapModelRow, ModelPayload, syncModelOverviewFloor } from './modelEditorRepository';

export async function getAllModels(db: sql.ConnectionPool) {
    const result = await measureDbRead(db, 'models.SP_GetAllModels', () => db.request().query('SELECT * FROM [dbo].[Models3D] WHERE [IsDeleted]=0 ORDER BY [CreatedAt] DESC'));
    return (result.recordset || []).map(mapModelRow);
}

export async function syncOverviewModelFloorId(db: sql.ConnectionPool, sqlTypes: typeof sql, overviewFloorId: string) {
    return syncModelOverviewFloor(db, sqlTypes, overviewFloorId);
}

export async function getModelByUuid(db: sql.ConnectionPool, sqlTypes: typeof sql, uuid: string) {
    const result = await db.request()
        .input('UUID', sqlTypes.NVarChar(50), uuid)
        .query('SELECT * FROM [dbo].[Models3D] WHERE [UUID]=@UUID AND [IsDeleted]=0');

    const row = result.recordset?.[0];
    return row ? mapModelRow(row) : null;
}

export async function upsertModel(db: sql.ConnectionPool, sqlTypes: typeof sql, model: ModelPayload) {
    await commitLegacyModels(db, sqlTypes, [model]);
}

export async function deleteModel(db: sql.ConnectionPool, sqlTypes: typeof sql, uuid: string) {
    await commitLegacyModels(db, sqlTypes, [], [uuid]);
}

export async function upsertModels(db: sql.ConnectionPool, sqlTypes: typeof sql, models: ModelPayload[]) {
    await commitLegacyModels(db, sqlTypes, models);
}

export async function getAvailableModels(db: sql.ConnectionPool) {
    const result = await db.request().execute('SP_GetAvailableModels');

    return (result.recordset || []).map(row => ({
        id: row.AvailableModelId || row.AvailableModelID || row.Id || 0,
        name: row.ModelName || '',
        file: row.Filename || row.FileName || '',
        thumb: row.Thumbnail || row.ThumbNail || row.thumbnail || '',
        scale: [
            row.DefaultScaleX ?? row.DefaultIScaleX ?? 2,
            row.DefaultScaleY ?? row.DefaultIScaleY ?? 2,
            row.DefaultScaleZ ?? row.DefaultIScaleZ ?? 2
        ],
        rotation: [
            row.DefaultRotationX ?? row.DefaultIRotationX ?? 90,
            row.DefaultRotationY ?? row.DefaultIRotationY ?? 90,
            row.DefaultRotationZ ?? row.DefaultIRotationZ ?? 1
        ]
    }));
}
