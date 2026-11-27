import type sql from 'mssql';
import {ReleaseError} from '../releases/manifest';
import type {AssetObjectStore} from './persistentAssetStore';

const objectStores = new WeakMap<sql.Transaction, AssetObjectStore>();

// Bind only inside an already verified staging transaction. Other callers
// retain inline SQL storage and cannot read object references by accident.
export function bindAssetObjectStore(tx: sql.Transaction, store?: AssetObjectStore) {
    if (store) objectStores.set(tx, store);
}

export async function assetBytesForInsert(tx: sql.Transaction, sha256: string, bytes: Buffer): Promise<Buffer|null> {
    const store = objectStores.get(tx);
    if (!store) return bytes;
    await store.put(sha256, bytes);
    return null;
}

export async function readAssetObjectBytes(tx: sql.Transaction, {bytes, sha256, sizeBytes}: {
    bytes: Buffer|null; sha256: string; sizeBytes: number;
}): Promise<Buffer> {
    if (bytes !== null) return bytes;
    const store = objectStores.get(tx);
    if (!store) throw new ReleaseError(503, 'WP11_OBJECT_STORAGE_UNAVAILABLE', 'Staging asset object storage is unavailable.');
    return store.get(sha256, sizeBytes);
}

export async function assertAssetObjectSchema(context: sql.ConnectionPool | sql.Transaction) {
    const [state] = (await context.request().query<{ready:number}>(`
        SELECT CASE WHEN
            COLUMNPROPERTY(OBJECT_ID(N'dbo.PortalAssetLibraryRevisions',N'U'),N'Bytes',N'AllowsNull')=1 AND
            COLUMNPROPERTY(OBJECT_ID(N'dbo.PortalModelAssetRevisions',N'U'),N'Bytes',N'AllowsNull')=1
            THEN 1 ELSE 0 END AS ready;
    `)).recordset;
    if (state?.ready !== 1) {
        throw new ReleaseError(503, 'WP11_OBJECT_SCHEMA_REQUIRED', 'Apply the WP11 object storage migration to staging.');
    }
}
