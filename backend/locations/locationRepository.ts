import { createHash } from 'crypto';
import type sql from 'mssql';
import { LOCATION_LANGUAGES, LocationPatch, validateLocationPatch } from './locationContract';

export class LocationError extends Error {
    constructor(public status: number, public code: string, message: string, public details?: unknown) { super(message); }
}

const FIELDS = [
    'a.AreaListID', 'a.MappedinID', 'a.FloorID', 'a.Name',
    ...['VN', 'EN', 'ZH', 'JA', 'KO'].map(key => `a.[${key}] AS Name_${key}`),
    'i.InformationID',
    ...['VI', 'EN', 'ZH', 'JA', 'KO'].map(key => `i.Information${key}`),
    ...['VN', 'EN', 'ZH', 'JA', 'KO'].map(key => `i.LocationDetail_${key}`),
    'i.UIImageUrl', 'i.MappedinImageUrl', 'i.RunUrl', 'i.Phone', 'i.OpeningHours'
].join(', ');

function aggregate(row: any) {
    const names: Record<string, string | null> = {};
    const descriptions: Record<string, string | null> = {};
    const locationDetail: Record<string, string | null> = {};
    for (const lang of LOCATION_LANGUAGES) {
        const key = lang.toUpperCase();
        names[lang] = row[`Name_${key}`] ?? null;
        descriptions[lang] = row[`Information${lang === 'vn' ? 'VI' : key}`] ?? null;
        locationDetail[lang] = row[`LocationDetail_${key}`] ?? null;
    }
    const result = {
        id: Number(row.AreaListID), mappedinId: row.MappedinID, floorId: row.FloorID,
        names, descriptions, locationDetail,
        phone: row.Phone ?? null, openingHours: row.OpeningHours ?? null,
        uiImage: row.UIImageUrl ?? null, editorImage: row.MappedinImageUrl ?? null,
        runUrl: row.RunUrl ?? null
    };
    // Revision covers all persisted fields served by this editor, including values not in the PATCH.
    return { ...result, revision: createHash('sha256').update(JSON.stringify(result)).digest('hex') };
}

async function readInside(tx: sql.Transaction, types: typeof import('mssql'), mappedinId: string, locked: boolean, selectCanonical = false) {
    const lock = locked ? ' WITH (UPDLOCK, HOLDLOCK)' : '';
    const result = await new types.Request(tx)
        .input('MappedinId', types.NVarChar(100), mappedinId)
        .query(`SELECT ${FIELDS}${selectCanonical ? `, CASE WHEN EXISTS (SELECT 1 FROM dbo.AreaCategory ac
                    JOIN dbo.SubCategories sc ON sc.SubCategoryID = ac.SubCategoryID
                    WHERE ac.AreaListID = a.AreaListID AND sc.CategoryID > 0) THEN 1 ELSE 0 END AS IsCategorized` : ''}
                FROM dbo.AreaList a${lock}
                LEFT JOIN dbo.AreaInformation i${lock} ON i.AreaListID = a.AreaListID
                WHERE a.MappedinID = @MappedinId
                ORDER BY a.AreaListID, i.InformationID`);
    const distinct = [...new Set(result.recordset.map((r: any) => r.AreaListID))];
    if (!distinct.length) throw new LocationError(404, 'LOCATION_NOT_FOUND', 'Không tìm thấy Mappedin ID trong dữ liệu nguồn.');
    if (distinct.length > 1 && !selectCanonical) {
        throw new LocationError(409, 'DUPLICATE_SOURCE_ID', 'Mappedin ID có nhiều AreaListID; chỉ được xem, chưa thể chỉnh sửa.', { areaListIds: distinct });
    }
    // Match the map's canonical identity: categorized first, then smallest AreaListID.
    const selectedId = selectCanonical
        ? result.recordset.slice().sort((a, b) => b.IsCategorized - a.IsCategorized || Number(a.AreaListID) - Number(b.AreaListID))[0].AreaListID
        : distinct[0];
    const selectedRows = result.recordset.filter(row => row.AreaListID === selectedId);
    if (selectedRows.length !== 1) throw new LocationError(409, 'DUPLICATE_INFORMATION', 'Có nhiều AreaInformation cho cùng một khu vực.');
    return aggregate(selectedRows[0]);
}

export async function getAdminLocation(db: sql.ConnectionPool, types: typeof import('mssql'), id: string, options: { selectCanonical?: boolean } = {}) {
    if (!id || id.length > 100) throw new LocationError(400, 'INVALID_ID', 'Mappedin ID không hợp lệ.');
    const tx = new types.Transaction(db);
    await tx.begin(types.ISOLATION_LEVEL.SERIALIZABLE);
    try {
        const result = await readInside(tx, types, id, false, options.selectCanonical);
        await tx.commit();
        return result;
    } catch (error) { await tx.rollback(); throw error; }
}

export async function patchAdminLocation(db: sql.ConnectionPool, types: typeof import('mssql'), id: string, expectedRevision: string, input: unknown, options: { selectCanonical?: boolean } = {}) {
    if (!id || id.length > 100) throw new LocationError(400, 'INVALID_ID', 'Mappedin ID không hợp lệ.');
    if (!/^[a-f0-9]{64}$/.test(expectedRevision || '')) throw new LocationError(428, 'REVISION_REQUIRED', 'Cần revision từ lần đọc gần nhất.');
    let patch: LocationPatch;
    try { patch = validateLocationPatch(input); }
    catch (error: any) { throw new LocationError(400, 'INVALID_PATCH', error.message); }
    const tx = new types.Transaction(db);
    await tx.begin(types.ISOLATION_LEVEL.SERIALIZABLE);
    try {
        const before = await readInside(tx, types, id, true, options.selectCanonical);
        if (expectedRevision !== before.revision) throw new LocationError(409, 'STALE_REVISION', 'Dữ liệu đã thay đổi; tải lại trước khi lưu.', { currentRevision: before.revision });

        const areaChanges: { column: string; value: string | null; max: number }[] = [];
        const infoChanges: { column: string; value: string | null; max: number }[] = [];
        const inputLocales = (field: 'names' | 'descriptions' | 'locationDetail', target: typeof areaChanges) => {
            for (const [lang, value] of Object.entries(patch[field] || {})) {
                const key = lang.toUpperCase();
                const column = field === 'names' ? key : field === 'descriptions' ? `Information${lang === 'vn' ? 'VI' : key}` : `LocationDetail_${key}`;
                target.push({ column, value, max: field === 'names' ? 255 : types.MAX });
            }
        };
        inputLocales('names', areaChanges);
        inputLocales('descriptions', infoChanges);
        inputLocales('locationDetail', infoChanges);
        for (const [field, column, max] of [
            ['phone', 'Phone', 50], ['hours', 'OpeningHours', 100], ['uiImage', 'UIImageUrl', 500],
            ['editorImage', 'MappedinImageUrl', 500], ['runUrl', 'RunUrl', 500]
        ] as const) {
            if (Object.prototype.hasOwnProperty.call(patch, field)) infoChanges.push({ column, value: (patch as any)[field], max });
        }
        const update = async (table: 'AreaList' | 'AreaInformation', changes: typeof areaChanges, rowId: number) => {
            if (!changes.length) return;
            const request = new types.Request(tx).input('RowId', types.Int, rowId);
            changes.forEach((entry, index) => request.input(`v${index}`, types.NVarChar(entry.max), entry.value));
            const sets = changes.map((entry, index) => `[${entry.column}]=@v${index}`).join(',');
            const where = table === 'AreaList' ? 'AreaListID' : 'AreaListID';
            await request.query(`UPDATE dbo.[${table}] SET ${sets} WHERE [${where}]=@RowId`);
        };
        await update('AreaList', areaChanges, before.id);
        if (infoChanges.length) {
            // Existing areas may legitimately have no AreaInformation; initialize only the requested fields.
            const result = await new types.Request(tx).input('AreaListID', types.Int, before.id)
                .query('SELECT InformationID FROM dbo.AreaInformation WITH (UPDLOCK, HOLDLOCK) WHERE AreaListID=@AreaListID');
            if (!result.recordset.length) {
                const request = new types.Request(tx).input('AreaListID', types.Int, before.id);
                infoChanges.forEach((entry, index) => request.input(`v${index}`, types.NVarChar(entry.max), entry.value));
                await request.query(`INSERT INTO dbo.AreaInformation (AreaListID, ${infoChanges.map(entry => `[${entry.column}]`).join(',')}) VALUES (@AreaListID, ${infoChanges.map((_, i) => `@v${i}`).join(',')})`);
            } else {
                await update('AreaInformation', infoChanges, before.id);
            }
        }
        const after = await readInside(tx, types, id, true, options.selectCanonical);
        await tx.commit();
        return after;
    } catch (error) { await tx.rollback(); throw error; }
}
