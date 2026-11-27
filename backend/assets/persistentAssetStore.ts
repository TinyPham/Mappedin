import {createHash, randomUUID} from 'node:crypto';
import {constants, type BigIntStats} from 'node:fs';
import fs from 'node:fs/promises';
import {basename, isAbsolute, join, parse, resolve, sep} from 'node:path';
import {ReleaseError} from '../releases/manifest';

export interface AssetObjectStore {
    put(sha256: string, bytes: Buffer): Promise<void>;
    get(sha256: string, sizeBytes: number): Promise<Buffer>;
}

const maxBytes = 8 * 1024 * 1024;
const windows = process.platform === 'win32';
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const unavailable = () => new ReleaseError(503, 'WP11_OBJECT_STORAGE_UNAVAILABLE', 'Asset object storage is unavailable.');
const integrity = () => new ReleaseError(409, 'WP11_OBJECT_INTEGRITY', 'Asset object failed integrity validation.');
const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;

function validateObject(sha256: string, sizeBytes: number) {
    if (typeof sha256 !== 'string' || sha256.length !== 64 || !/^[a-f0-9]+$/.test(sha256) ||
        !Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || sizeBytes > maxBytes) throw integrity();
}

function absoluteRoot(root: string) {
    if (typeof root !== 'string' || /[\u0000-\u001f\u007f]/.test(root)) throw unavailable();
    // A Windows volume must be drive-qualified. UNC and device namespaces bypass that check.
    if (windows ? !/^[a-z]:[\\/]/i.test(root) : !isAbsolute(root) || root.startsWith('//')) throw unavailable();
    const parts = windows ? root.slice(3).split(/[\\/]/) : root.slice(1).split('/');
    const reservedDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$) *(?:\.|$)/i;
    if (parts.some(part => part === '.' || part === '..' ||
        (windows && (/[<>:"|?*]|[. ]$/.test(part) || reservedDevice.test(part))))) throw unavailable();
    return resolve(root);
}

async function storageOperation<T>(operation: () => Promise<T>): Promise<T> {
    try {
        return await operation();
    } catch (error) {
        if (error instanceof ReleaseError) throw error;
        throw unavailable();
    }
}

async function inspectRoot(root: string) {
    return storageOperation(async () => {
        const volume = parse(root).root;
        let current = volume;
        let entry = await fs.lstat(current, {bigint: true});
        if (!entry.isDirectory()) throw unavailable();
        for (const part of root.slice(volume.length).split(sep).filter(Boolean)) {
            current = join(current, part);
            entry = await fs.lstat(current, {bigint: true});
            if (!entry.isDirectory()) throw unavailable();
        }
        return entry;
    });
}

async function removeTemp(path: string, created: BigIntStats) {
    try {
        const current = await fs.lstat(path, {bigint: true});
        if (!current.isFile() || !sameFile(created, current)) throw unavailable();
        await fs.unlink(path);
    } catch (error) {
        if (errno(error) !== 'ENOENT') throw error;
    }
}

/** The provisioned root and its ancestors must be protected from untrusted mutation. */
export async function openPersistentAssetStore(root: string): Promise<AssetObjectStore & {checkReady(): Promise<void>}> {
    const directory = absoluteRoot(root);
    const identity = await inspectRoot(directory);

    async function checkRoot() {
        if (!sameFile(identity, await inspectRoot(directory))) throw unavailable();
    }

    async function checkReady() {
        await storageOperation(async () => {
            await checkRoot();
            await fs.access(directory, constants.R_OK | constants.W_OK | constants.X_OK);
            // Opening the directory also exercises read access under Windows ACLs.
            const handle = await fs.opendir(directory);
            await handle.close();
            await checkRoot();
        });
    }

    async function syncDirectory() {
        // Node cannot open a Windows directory with a handle suitable for fsync.
        if (windows) return;
        const handle = await fs.open(directory, readFlags | constants.O_DIRECTORY);
        try {
            if (!sameFile(identity, await handle.stat({bigint: true}))) throw unavailable();
            await handle.sync();
        } finally {
            await handle.close();
        }
    }

    async function get(sha256: string, sizeBytes: number): Promise<Buffer> {
        validateObject(sha256, sizeBytes);
        return storageOperation(async () => {
            await checkRoot();
            const path = join(directory, sha256);
            const size = BigInt(sizeBytes);
            try {
                const entry = await fs.lstat(path, {bigint: true});
                if (!entry.isFile() || entry.size !== size ||
                    (windows && basename(await fs.realpath(path)) !== sha256)) throw integrity();
                const file = await fs.open(path, readFlags);
                try {
                    const opened = await file.stat({bigint: true});
                    const current = await fs.lstat(path, {bigint: true});
                    if (!opened.isFile() || !current.isFile() || !sameFile(entry, opened) ||
                        !sameFile(current, opened) || opened.size !== size) throw integrity();
                    await checkRoot();

                    const bytes = Buffer.alloc(sizeBytes);
                    let offset = 0;
                    while (offset < bytes.length) {
                        const {bytesRead} = await file.read(bytes, offset, bytes.length - offset, offset);
                        if (!bytesRead) throw integrity();
                        offset += bytesRead;
                    }
                    if ((await file.stat({bigint: true})).size !== size || digest(bytes) !== sha256) throw integrity();
                    return bytes;
                } finally {
                    await file.close();
                }
            } catch (error) {
                if (errno(error) === 'ENOENT' || errno(error) === 'ELOOP') {
                    await checkRoot();
                    throw integrity();
                }
                throw error;
            }
        });
    }

    async function put(sha256: string, bytes: Buffer): Promise<void> {
        if (!Buffer.isBuffer(bytes)) throw integrity();
        validateObject(sha256, bytes.length);
        const snapshot = Buffer.from(bytes);
        if (digest(snapshot) !== sha256) throw integrity();

        await storageOperation(async () => {
            await checkRoot();
            const path = join(directory, sha256);
            const temp = join(directory, `.wp11-${randomUUID()}.tmp`);
            const file = await fs.open(temp, 'wx', 0o600);
            let created: BigIntStats | undefined;
            try {
                try {
                    created = await file.stat({bigint: true});
                    await file.writeFile(snapshot);
                    await file.sync();
                } finally {
                    await file.close();
                }

                await checkRoot();
                const current = await fs.lstat(temp, {bigint: true});
                if (!current.isFile() || !sameFile(created, current)) throw unavailable();
                try {
                    // Creating a hard link publishes the complete file and fails if the name exists.
                    await fs.link(temp, path);
                } catch (error) {
                    if (errno(error) !== 'EEXIST') throw error;
                    await get(sha256, snapshot.length);
                }
            } finally {
                if (created) {
                    await checkRoot();
                    await removeTemp(temp, created);
                }
            }
            await syncDirectory();
        });
    }

    await checkReady();
    return {put, get, checkReady};
}
