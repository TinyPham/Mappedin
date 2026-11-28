import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import test from 'node:test';
import sharp from 'sharp';
import {prepareAssetImage,validateAssetUpload,validateAssetReview,validateAssetList} from './assetLibraryImage';
import {assertAssetLibraryCapacity,ASSET_LIBRARY_MAX_BYTES} from './assetLibraryRepository';

const hash=(value:Buffer)=>createHash('sha256').update(value).digest('hex');
const dataUrl=(mime:string,bytes:Buffer)=>`data:${mime};base64,${bytes.toString('base64')}`;
const pixels={create:{width:4,height:3,channels:3 as const,background:'#3377bb'}};
const code=(expected:string)=>(error:unknown)=>typeof error==='object'&&error!==null&&'code' in error&&error.code===expected;

test('decodes and re-encodes supported formats with bounds and independent hashes',async()=>{
    for(const type of ['png','jpeg','webp'] as const){
        const input=await sharp(pixels).toFormat(type).toBuffer();
        const result=await prepareAssetImage(dataUrl('image/'+type,input));
        assert.equal(result.mimeType,'image/'+type);
        assert.equal(result.sourceSha256,hash(input));
        assert.equal(result.sha256,hash(result.bytes));
        assert.deepEqual([result.width,result.height],[4,3]);
        assert.equal(result.sizeBytes,result.bytes.length);
    }
});

test('orients canonical pixels and discards EXIF metadata',async()=>{
    const input=await sharp(pixels).withMetadata({orientation:6}).jpeg().toBuffer();
    const result=await prepareAssetImage(dataUrl('image/jpeg',input));
    const metadata=await sharp(result.bytes).metadata();
    assert.deepEqual([result.width,result.height],[3,4]);
    assert.equal(metadata.orientation,undefined);
    assert.equal(metadata.exif,undefined);
});

test('rejects disguised, corrupt, truncated, animated and oversized raster input',async()=>{
    const input=await sharp(pixels).png().toBuffer();
    const oversized=await sharp({create:{...pixels.create,width:4097}}).png().toBuffer();
    const apng=Buffer.concat([input.subarray(0,33),Buffer.from('000000086163544c000000020000000000000000','hex'),input.subarray(33)]);
    for(const bad of [
        dataUrl('image/png',Buffer.from('<svg/>')),dataUrl('image/jpeg',input),dataUrl('image/png',input.subarray(0,36)),
        dataUrl('image/png',oversized),dataUrl('image/png',apng),'data:image/png;base64,YQ',
        dataUrl('image/webp',Buffer.alloc(5*1024*1024+1))
    ]) await assert.rejects(()=>prepareAssetImage(bad),code('WP11_INVALID_IMAGE'));
});

test('validates exact upload and review fields including alt and optimistic revision rules',()=>{
    const upload={assetId:null,expectedRevision:0,kind:'icon',label:'Biểu tượng',originalFilename:'Bản đồ.png',
        licenseNote:'Ảnh do đơn vị tạo',image:'data:image/png;base64,YQ==',idempotencyKey:randomUUID()};
    assert.equal(validateAssetUpload(upload).altText,'');
    assert.equal(validateAssetUpload({...upload,altText:'Biểu tượng thông tin'}).altText,'Biểu tượng thông tin');
    for(const invalid of [{originalFilename:'../icon.png'},{expectedRevision:1},{licenseNote:' '},{sourceUrl:'https://example.invalid'},
        {assetId:randomUUID()},{label:'abc\r\n'},{altText:'x'.repeat(201)}]) {
        assert.throws(()=>validateAssetUpload({...upload,...invalid}),code('WP11_INVALID_INPUT'));
    }
    const review={decision:'approve',note:'Quyền sử dụng đã xác minh',expectedSha256:'A'.repeat(64),idempotencyKey:randomUUID()};
    assert.equal(validateAssetReview(review).expectedSha256,'a'.repeat(64));
    assert.throws(()=>validateAssetReview({...review,decision:'publish'}),code('WP11_INVALID_INPUT'));
    assert.deepEqual(validateAssetList({}),{limit:50,offset:0});
    for(const invalid of [{limit:'0'},{offset:'-1'},{limit:['1','2']},{offset:'1e3'}]) {
        assert.throws(()=>validateAssetList(invalid),code('WP11_INVALID_INPUT'));
    }
});

test('allows the exact staging storage limit and fails closed above it or on invalid totals',()=>{
    assert.doesNotThrow(()=>assertAssetLibraryCapacity(String(ASSET_LIBRARY_MAX_BYTES-1),1));
    assert.throws(()=>assertAssetLibraryCapacity(ASSET_LIBRARY_MAX_BYTES,1),code('WP11_STORAGE_LIMIT'));
    assert.throws(()=>assertAssetLibraryCapacity('invalid',1),code('WP11_CONTENT_INTEGRITY'));
});
