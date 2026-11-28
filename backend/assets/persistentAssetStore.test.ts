import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, sep} from 'node:path';
import test, {type TestContext} from 'node:test';
import {ReleaseError} from '../releases/manifest';
import {openPersistentAssetStore} from './persistentAssetStore';

const maxBytes = 8 * 1024 * 1024;
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const payload = Buffer.from('persistent WP11 asset');
const sha256 = digest(payload);

async function fixture(t: TestContext) {
    const parent = await fs.mkdtemp(join(await fs.realpath(tmpdir()), 'wp11-store-'));
    t.after(() => fs.rm(parent, {recursive: true, force: true}));
    const root = join(parent, 'objects');
    await fs.mkdir(root);
    return {root, parent};
}

function releaseError(root: string, status: number, code: string) {
    return (error: unknown) => {
        assert.ok(error instanceof ReleaseError);
        assert.equal(error.status, status);
        assert.equal(error.code, code);
        assert.ok(!error.message.includes(root));
        assert.equal(Reflect.get(error, 'cause'), undefined);
        return true;
    };
}

const integrity = (root: string) => releaseError(root, 409, 'WP11_OBJECT_INTEGRITY');
const unavailable = (root: string) => releaseError(root, 503, 'WP11_OBJECT_STORAGE_UNAVAILABLE');

test('a fresh process reads an object using its digest and expected length', async t => {
    const {root} = await fixture(t);
    const store = await openPersistentAssetStore(root);
    await store.put(sha256, payload);
    assert.deepEqual(await fs.readdir(root), [sha256]);

    const restarted = spawnSync(process.execPath, ['-r', require.resolve('ts-node/register/transpile-only'), '-e', `
        const [provider, root, digest, size] = process.argv.slice(1);
        (async () => {
            const store = await require(provider).openPersistentAssetStore(root);
            process.stdout.write(await store.get(digest, Number(size)));
        })().catch(error => { console.error(error); process.exitCode = 1; });
    `, require.resolve('./persistentAssetStore'), root, sha256, String(payload.length)], {
        cwd: join(__dirname, '..'), timeout: 15_000,
    });
    assert.ifError(restarted.error);
    assert.equal(restarted.status, 0, restarted.stderr.toString());
    assert.deepEqual(restarted.stdout, payload);
});

test('concurrent writers converge and a repeated put preserves the published file', async t => {
    const {root} = await fixture(t);
    const stores = await Promise.all(Array.from({length: 4}, () => openPersistentAssetStore(root)));
    await Promise.all(Array.from({length: 24}, (_, i) => stores[i % stores.length].put(sha256, payload)));

    const file = join(root, sha256);
    const published = await fs.stat(file, {bigint: true});
    await stores[0].put(sha256, payload);
    assert.equal((await fs.stat(file, {bigint: true})).ino, published.ino);
    assert.deepEqual(await stores[1].get(sha256, payload.length), payload);
    assert.deepEqual(await fs.readdir(root), [sha256]);
});

test('a failed publication exposes no partial object and removes only its own temp', async t => {
    const {root} = await fixture(t);
    const abandoned = `.wp11-${randomUUID()}.tmp`;
    await fs.writeFile(join(root, abandoned), payload.subarray(0, 3));
    const store = await openPersistentAssetStore(root);
    await assert.rejects(store.get(sha256, payload.length), integrity(root));

    let staged: {source: string; target: string; bytes: Buffer};
    let visibilityError: unknown;
    const publication = t.mock.method(fs, 'link', async (source: string, target: string) => {
        staged = {source, target, bytes: await fs.readFile(source)};
        try {
            await store.get(sha256, payload.length);
        } catch (error) {
            visibilityError = error;
        }
        throw Object.assign(new Error(`simulated filesystem failure at ${target}`), {code: 'EIO'});
    });
    await assert.rejects(store.put(sha256, payload), unavailable(root));
    assert.ok(staged);
    assert.equal(dirname(staged.source), root);
    assert.equal(staged.target, join(root, sha256));
    assert.deepEqual(staged.bytes, payload);
    integrity(root)(visibilityError);
    publication.mock.restore();

    assert.deepEqual(await fs.readdir(root), [abandoned]);
    await store.put(sha256, payload);
    assert.deepEqual(await store.get(sha256, payload.length), payload);
    assert.deepEqual(await fs.readFile(join(root, abandoned)), payload.subarray(0, 3));
    assert.deepEqual((await fs.readdir(root)).sort(), [abandoned, sha256].sort());
});

test('a failed temp sync prevents publication and leaves the store retryable', async t => {
    const {root} = await fixture(t);
    const store = await openPersistentAssetStore(root);
    const open = fs.open;
    let syncAttempts = 0;
    const intercepted = t.mock.method(fs, 'open', async (path: string, flags: string, mode: number) => {
        const handle = await open(path, flags, mode);
        if (flags === 'wx') {
            t.mock.method(handle, 'sync', async () => {
                syncAttempts++;
                throw Object.assign(new Error(`simulated sync failure at ${path}`), {code: 'EIO'});
            });
        }
        return handle;
    });
    await assert.rejects(store.put(sha256, payload), unavailable(root));
    assert.equal(syncAttempts, 1);
    assert.deepEqual(await fs.readdir(root), []);
    intercepted.mock.restore();
    await store.put(sha256, payload);
    assert.deepEqual(await store.get(sha256, payload.length), payload);
});

test('preserves a temp-path replacement when the original file identity could not be read', async t => {
    const {root} = await fixture(t);
    const store = await openPersistentAssetStore(root);
    const open = fs.open;
    const displaced = join(root, 'displaced');
    const replacement = Buffer.from('a different file');
    let temp: string;
    t.mock.method(fs, 'open', async (path: string, flags: string, mode: number) => {
        const handle = await open(path, flags, mode);
        if (flags === 'wx') {
            temp = path;
            t.mock.method(handle, 'stat', async () => {
                await fs.rename(path, displaced);
                await fs.writeFile(path, replacement);
                throw Object.assign(new Error(`simulated stat failure at ${path}`), {code: 'EIO'});
            });
        }
        return handle;
    });

    await assert.rejects(store.put(sha256, payload), unavailable(root));
    assert.ok(temp);
    assert.deepEqual(await fs.readFile(temp), replacement);
    await assert.rejects(store.get(sha256, payload.length), integrity(root));
});

test('rejects missing, wrong-length and corrupt objects without replacing a corrupt file', async t => {
    const {root} = await fixture(t);
    const store = await openPersistentAssetStore(root);
    const file = join(root, sha256);
    await assert.rejects(store.get(sha256, payload.length), integrity(root));

    await fs.writeFile(file, payload.subarray(1));
    await assert.rejects(store.get(sha256, payload.length), integrity(root));

    const corrupt = Buffer.alloc(payload.length, 42);
    await fs.writeFile(file, corrupt);
    await assert.rejects(store.get(sha256, payload.length), integrity(root));
    await assert.rejects(store.put(sha256, payload), integrity(root));
    assert.deepEqual(await fs.readFile(file), corrupt);
    assert.deepEqual(await fs.readdir(root), [sha256]);
});

test('validates digest names, bytes and sizes before accessing objects', async t => {
    const {root} = await fixture(t);
    const store = await openPersistentAssetStore(root);
    for (const bad of ['', '../outside', `${sha256}\n`, `${sha256}:stream`, sha256.toUpperCase()]) {
        await assert.rejects(store.get(bad, payload.length), integrity(root));
        await assert.rejects(store.put(bad, payload), integrity(root));
    }
    for (const bad of [-1, 1.5, NaN, Infinity, maxBytes + 1]) {
        await assert.rejects(store.get(sha256, bad), integrity(root));
    }
    await assert.rejects(store.put(sha256, Buffer.from('different')), integrity(root));
    await assert.rejects(store.put(sha256, Buffer.alloc(maxBytes + 1)), integrity(root));
    assert.deepEqual(await fs.readdir(root), []);
});

test('an uppercase on-disk name cannot stand in for the lowercase digest name', {skip: process.platform !== 'win32'}, async t => {
    const {root} = await fixture(t);
    const store = await openPersistentAssetStore(root);
    const uppercase = sha256.toUpperCase();
    await fs.writeFile(join(root, uppercase), payload);
    try {
        await fs.stat(join(root, sha256));
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        t.skip('Requires case-insensitive filename lookup');
        return;
    }
    await assert.rejects(store.get(sha256, payload.length), integrity(root));
    await assert.rejects(store.put(sha256, payload), integrity(root));
    assert.deepEqual(await fs.readdir(root), [uppercase]);
});

test('accepts empty and 8 MiB objects and rejects an oversized file with a small expected length', async t => {
    const {root} = await fixture(t);
    const store = await openPersistentAssetStore(root);
    for (const data of [Buffer.alloc(0), Buffer.alloc(maxBytes, 42)]) {
        const hash = digest(data);
        await store.put(hash, data);
        assert.deepEqual(await store.get(hash, data.length), data);
    }
    const file = join(root, sha256);
    await fs.writeFile(file, payload);
    await fs.truncate(file, maxBytes + 1);
    await assert.rejects(store.get(sha256, payload.length), integrity(root));
});

test('takes ownership of a byte snapshot when put starts', async t => {
    const {root} = await fixture(t);
    const store = await openPersistentAssetStore(root);
    const bytes = Buffer.from(payload);
    const put = store.put(sha256, bytes);
    bytes.fill(0);
    await put;
    assert.deepEqual(await store.get(sha256, payload.length), payload);
});

test('requires a pre-provisioned absolute directory and rejects linked roots and ancestors', async t => {
    const {root, parent} = await fixture(t);
    const missing = join(parent, 'missing');
    const ordinaryFile = join(parent, 'ordinary-file');
    await fs.writeFile(ordinaryFile, 'file');
    for (const bad of ['', 'relative', missing, ordinaryFile, `${root}${sep}..${sep}objects`, `${root}\0`]) {
        await assert.rejects(openPersistentAssetStore(bad), unavailable(parent));
    }
    await assert.rejects(fs.lstat(missing), {code: 'ENOENT'});
    if (process.platform === 'win32') {
        await assert.rejects(openPersistentAssetStore(root.slice(2)), unavailable(parent));
        await assert.rejects(openPersistentAssetStore(`\\\\?\\${root}`), unavailable(parent));
        await assert.rejects(openPersistentAssetStore(`${root}:stream`), unavailable(parent));
    }

    const linked = join(parent, 'linked');
    await fs.mkdir(join(root, 'nested'));
    await fs.symlink(root, linked, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(openPersistentAssetStore(linked), unavailable(parent));
    await assert.rejects(openPersistentAssetStore(join(linked, 'nested')), unavailable(parent));
});

test('rejects an object name occupied by a directory or a directory link', async t => {
    const {root, parent} = await fixture(t);
    const store = await openPersistentAssetStore(root);
    const file = join(root, sha256);
    await fs.mkdir(file);
    await assert.rejects(store.get(sha256, payload.length), integrity(root));
    await fs.rmdir(file);

    await fs.symlink(parent, file, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(store.get(sha256, payload.length), integrity(root));
    await assert.rejects(store.put(sha256, payload), integrity(root));
    assert.ok((await fs.lstat(file)).isSymbolicLink());
    assert.deepEqual(await fs.readdir(root), [sha256]);
});

test('rejects a file symlink even when the target bytes are valid', async t => {
    const {root, parent} = await fixture(t);
    const file = join(root, sha256);
    const outside = join(parent, 'outside');
    await fs.writeFile(outside, payload);
    try {
        await fs.symlink(outside, file, 'file');
    } catch (error) {
        if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        t.skip('Windows file symlinks require Developer Mode or elevated privileges');
        return;
    }
    const store = await openPersistentAssetStore(root);
    await assert.rejects(store.get(sha256, payload.length), integrity(root));
    await assert.rejects(store.put(sha256, payload), integrity(root));
    assert.deepEqual(await fs.readFile(outside), payload);
});

test('a store rejects a root replaced with a different directory', async t => {
    const {root, parent} = await fixture(t);
    const store = await openPersistentAssetStore(root);
    await store.checkReady();
    await fs.rename(root, join(parent, 'previous-root'));
    await assert.rejects(store.checkReady(), unavailable(parent));
    await assert.rejects(store.get(sha256, payload.length), unavailable(parent));
    await fs.mkdir(root);
    await assert.rejects(store.checkReady(), unavailable(parent));
    await assert.rejects(store.put(sha256, payload), unavailable(parent));
    assert.deepEqual(await fs.readdir(root), []);
});

test('readiness checks live directory access without writing', async t => {
    const {root} = await fixture(t);
    const store = await openPersistentAssetStore(root);
    await store.checkReady();
    const access = t.mock.method(fs, 'access', async (path: string) => {
        assert.equal(path, root);
        throw Object.assign(new Error(`simulated denial at ${path}`), {code: 'EACCES'});
    });
    await assert.rejects(store.checkReady(), unavailable(root));
    assert.equal(access.mock.callCount(), 1);
    access.mock.restore();

    const opendir = t.mock.method(fs, 'opendir', async (path: string) => {
        assert.equal(path, root);
        throw Object.assign(new Error(`simulated ACL denial at ${path}`), {code: 'EACCES'});
    });
    await assert.rejects(store.checkReady(), unavailable(root));
    assert.equal(opendir.mock.callCount(), 1);
    assert.deepEqual(await fs.readdir(root), []);
});
