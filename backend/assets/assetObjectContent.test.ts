import assert from 'node:assert/strict';
import test from 'node:test';
import type sql from 'mssql';
import {createHash} from 'node:crypto';
import {assetBytesForInsert, bindAssetObjectStore, readAssetObjectBytes} from './assetObjectContent';

const bytes=Buffer.from('canonical fixture');
const sha256=createHash('sha256').update(bytes).digest('hex');
const fixture={bytes:null,sha256,sizeBytes:bytes.length};
const transaction=()=>({} as sql.Transaction);

test('legacy bytes stay inline while a bound transaction writes an object reference',async()=>{
    const legacy=transaction(), external=transaction();
    const objects=new Map<string,Buffer>();
    bindAssetObjectStore(external,{
        async put(digest,value) {objects.set(digest,value);},
        async get(digest) {return objects.get(digest);}
    });
    assert.equal(await assetBytesForInsert(legacy,sha256,bytes),bytes);
    assert.equal(await assetBytesForInsert(external,sha256,bytes),null);
    assert.equal(await readAssetObjectBytes(external,fixture),bytes);
    assert.equal(await readAssetObjectBytes(legacy,{...fixture,bytes}),bytes);
    await assert.rejects(()=>readAssetObjectBytes(legacy,fixture),{code:'WP11_OBJECT_STORAGE_UNAVAILABLE'});
});

test('propagates storage failures before SQL can commit an object reference',async()=>{
    const tx=transaction();
    const failure=new Error('unavailable fixture');
    bindAssetObjectStore(tx,{
        async put() {throw failure;},
        async get() {throw failure;}
    });
    await assert.rejects(()=>assetBytesForInsert(tx,sha256,bytes),failure);
    await assert.rejects(()=>readAssetObjectBytes(tx,fixture),failure);
});
