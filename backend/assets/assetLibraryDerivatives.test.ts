import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import sharp from 'sharp';
import * as images from './assetLibraryImage';

const {assetDigest,prepareAssetImage}=images;
const deriveAssetThumbnail=Reflect.get(images,'deriveAssetThumbnail');
const validateAssetDerivation=Reflect.get(images,'validateAssetDerivation');
const code=(expected:string)=>(error:unknown)=>typeof error==='object'&&error!==null&&'code' in error&&error.code===expected;
const a=255;
const red=[a,0,0,a];
const green=[0,a,0,a];

test('requires the exact derivative fields and bounds, including an explicit crop or null',()=>{
    assert.equal(typeof validateAssetDerivation,'function');
    const request={expectedSha256:'A'.repeat(64),crop:null,maxWidth:1024,maxHeight:1,
        label:'  Ảnh thu nhỏ  ',altText:'',idempotencyKey:randomUUID()};
    assert.deepEqual(validateAssetDerivation(request),{...request,expectedSha256:'a'.repeat(64),label:'Ảnh thu nhỏ'});
    for(const fields of [
        {crop:undefined},{crop:{left:0,top:0,width:1,height:1,unit:'px'}},
        {crop:{left:-1,top:0,width:1,height:1}},{crop:{left:0,top:0,width:0,height:1}},
        {maxWidth:1025},{maxHeight:0},{maxHeight:1.5},{maxHeight:'1'},{altText:undefined},{licenseNote:'Untrusted override'}
    ]) assert.throws(()=>validateAssetDerivation({...request,...fields}),code('WP11_INVALID_INPUT'));
});

test('extracts canonical RGBA pixels before fitting bounds, preserves alpha and never enlarges',async()=>{
    assert.equal(typeof deriveAssetThumbnail,'function');
    const transparentBlue=[0,0,a,0];
    const source=await sharp(Buffer.from([...red,...green,...transparentBlue,...red,...green,...transparentBlue]),
        {raw:{width:3,height:2,channels:4}}).png().toBuffer();
    const canonical=await prepareAssetImage('data:image/png;base64,'+source.toString('base64'));
    const crop={left:1,top:0,width:2,height:2};
    const thumb=await deriveAssetThumbnail(canonical,{crop,maxWidth:1024,maxHeight:1024});
    assert.deepEqual([thumb.width,thumb.height,thumb.mimeType],[2,2,'image/png']);
    assert.equal(thumb.sourceSha256,canonical.sha256);
    assert.equal(thumb.sha256,assetDigest(thumb.bytes));
    const rgba=await sharp(thumb.bytes).ensureAlpha().raw().toBuffer();
    assert.deepEqual([...rgba.subarray(0,4)],green);
    assert.equal(rgba[7],0);
    const resized=await deriveAssetThumbnail(canonical,{crop,maxWidth:1,maxHeight:2});
    assert.deepEqual([resized.width,resized.height],[1,1]);
    const uncropped=await deriveAssetThumbnail(canonical,{crop:null,maxWidth:2,maxHeight:2});
    assert.deepEqual([uncropped.width,uncropped.height],[2,1]);
    await assert.rejects(()=>deriveAssetThumbnail(canonical,{crop:{...crop,left:2},maxWidth:2,maxHeight:2}),
        code('WP11_INVALID_INPUT'));
});
