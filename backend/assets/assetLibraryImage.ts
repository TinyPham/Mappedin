import {createHash} from 'node:crypto';
import sharp from 'sharp';
import {PlaceReadError} from '../places/placeRepository';
import {uuid} from '../releases/manifest';

export const MAX_IMAGE_BYTES=5*1024*1024;
const maxEdge=4096;
const maxBase64Length=4*Math.ceil(MAX_IMAGE_BYTES/3);
const formats=['png','jpeg','webp'] as const;
type Format=typeof formats[number];
export type AssetKind='photo'|'icon'|'thumbnail';
export type AssetImage={bytes:Buffer;sourceSha256:string;sha256:string;mimeType:`image/${Format}`;
    sizeBytes:number;width:number;height:number};
const maxThumbnailEdge=1024;
type Crop={left:number;top:number;width:number;height:number};
export type AssetThumbnailTransform={crop:Crop|null;maxWidth:number;maxHeight:number};
let processing=0;

function invalid(message:string):never {throw new PlaceReadError(400,'WP11_INVALID_INPUT',message);}
function invalidImage():never {
    throw new PlaceReadError(400,'WP11_INVALID_IMAGE','Dùng ảnh PNG, JPEG hoặc WebP tĩnh, tối đa 5 MiB và 4096 px mỗi cạnh.');
}
export function assetDigest(bytes:Buffer) {return createHash('sha256').update(bytes).digest('hex');}

function checkedObject(value:unknown,required:string[],optional:string[]=[]):Record<string,unknown> {
    if (!value||typeof value!=='object'||Array.isArray(value)||
        required.some(key=>!Object.prototype.hasOwnProperty.call(value,key))||
        Object.keys(value).some(key=>!required.includes(key)&&!optional.includes(key))) {
        invalid('Các trường yêu cầu không hợp lệ.');
    }
    return value as Record<string,unknown>;
}
function checkedText(value:unknown,max:number,label:string,allowEmpty=false):string {
    if(typeof value!=='string'||value.length>max||(!allowEmpty&&!value.trim())||/[\u0000-\u001f\u007f]/.test(value)) {
        invalid(`${label} không hợp lệ.`);
    }
    return value.trim();
}
export function validateAssetId(value:unknown):string {
    try{return uuid(value);}catch{return invalid('Cần một định danh UUID hợp lệ.');}
}
export function validateAssetRevision(value:unknown) {
    if(typeof value!=='string'||!/^[1-9]\d{0,9}$/.test(value)||Number(value)>2147483647) invalid('Phiên bản không hợp lệ.');
    return Number(value);
}
export function validateAssetList(value:unknown) {
    const {limit='50',offset='0'}=checkedObject(value,[],['limit','offset']);
    const integer=(raw:unknown,max:number)=>{
        if(typeof raw!=='string'||!/^(?:0|[1-9]\d{0,9})$/.test(raw)||Number(raw)>max) invalid('Tham số phân trang không hợp lệ.');
        return Number(raw);
    };
    const size=integer(limit,100);
    if(!size) invalid('Cỡ trang tối thiểu là một tài nguyên.');
    return {limit:size,offset:integer(offset,2147483647)};
}
export function validateAssetUpload(value:unknown) {
    const {assetId,expectedRevision,kind,label,originalFilename,licenseNote,image,idempotencyKey,altText=''}=checkedObject(value,
        ['assetId','expectedRevision','kind','label','originalFilename','licenseNote','image','idempotencyKey'],['altText']);
    const id=assetId===null?null:validateAssetId(assetId);
    if(typeof expectedRevision!=='number'||!Number.isInteger(expectedRevision)||expectedRevision<0||expectedRevision>=2147483647||
        (id===null)!==(expectedRevision===0)) invalid('Cần đúng phiên bản tài nguyên hiện tại.');
    if(kind!=='photo'&&kind!=='icon'&&kind!=='thumbnail') invalid('Loại tài nguyên không hợp lệ.');
    const filename=checkedText(originalFilename,200,'Tên tệp');
    if(/[\\/]/.test(filename)||filename==='.'||filename==='..') invalid('Chỉ gửi tên tệp, không gửi đường dẫn.');
    if(typeof image!=='string') invalid('Cần nội dung ảnh.');
    if(image.length>maxBase64Length+32) invalidImage();
    return {assetId:id,expectedRevision,kind:kind as AssetKind,label:checkedText(label,160,'Tên tài nguyên'),originalFilename:filename,
        licenseNote:checkedText(licenseNote,500,'Bằng chứng quyền sử dụng'),altText:checkedText(altText,200,'Mô tả ảnh',true),
        image,idempotencyKey:validateAssetId(idempotencyKey)};
}
export function validateAssetReview(value:unknown) {
    const {decision,note,expectedSha256,idempotencyKey}=checkedObject(value,['decision','note','expectedSha256','idempotencyKey']);
    if((decision!=='approve'&&decision!=='reject')||typeof expectedSha256!=='string'||!(/^[\da-f]{64}$/i).test(expectedSha256)) {
        invalid('Quyết định hoặc mã kiểm tra nội dung không hợp lệ.');
    }
    return {decision:decision as 'approve'|'reject',note:checkedText(note,500,'Ghi chú duyệt'),
        expectedSha256:expectedSha256.toLowerCase(),idempotencyKey:validateAssetId(idempotencyKey)};
}

export function validateAssetDerivation(value:unknown) {
    const {expectedSha256,crop,maxWidth,maxHeight,label,altText,idempotencyKey}=checkedObject(value,
        ['expectedSha256','crop','maxWidth','maxHeight','label','altText','idempotencyKey']);
    if(typeof expectedSha256!=='string'||!(/^[\da-f]{64}$/i).test(expectedSha256)) {
        invalid('Mã kiểm tra nội dung không hợp lệ.');
    }
    const integer=(raw:unknown,min:number,max:number)=>{
        if(typeof raw!=='number'||!Number.isInteger(raw)||raw<min||raw>max) {
            invalid('Tọa độ và kích thước ảnh phải là số nguyên trong giới hạn.');
        }
        return raw;
    };
    let rectangle:Crop|null=null;
    if(crop!==null) {
        const {left,top,width,height}=checkedObject(crop,['left','top','width','height']);
        rectangle={
            left:integer(left,0,maxEdge-1),top:integer(top,0,maxEdge-1),
            width:integer(width,1,maxEdge),height:integer(height,1,maxEdge)
        };
    }
    return {
        expectedSha256:expectedSha256.toLowerCase(),crop:rectangle,
        maxWidth:integer(maxWidth,1,maxThumbnailEdge),maxHeight:integer(maxHeight,1,maxThumbnailEdge),
        label:checkedText(label,160,'Tên tài nguyên'),altText:checkedText(altText,200,'Mô tả ảnh',true),
        idempotencyKey:validateAssetId(idempotencyKey)
    };
}

function staticPng(bytes:Buffer) {
    if(!bytes.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))) return false;
    for(let i=8;i+12<=bytes.length;){
        const length=bytes.readUInt32BE(i);
        if(length>bytes.length-i-12) return false;
        const chunk=bytes.toString('ascii',i+4,i+8);
        if(chunk==='acTL'||chunk==='fcTL'||chunk==='fdAT') return false;
        if(chunk==='IEND') return length===0;
        i+=length+12;
    }
    return false;
}

function hasImageSignature(format:Format,bytes:Buffer) {
    if(format==='png') return staticPng(bytes);
    if(format==='jpeg') return bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff;
    return bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP';
}

export async function prepareAssetImage(value:string):Promise<AssetImage> {
    const header=/^data:image\/(png|jpeg|webp);base64,/.exec(value);
    const format=formats.find(item=>item===header?.[1]);
    if(!format||!header||value.length-header[0].length>maxBase64Length) return invalidImage();
    const encoded=value.slice(header[0].length);
    if(!encoded||encoded.length%4||(!/^[a-z\d+/]+={0,2}$/i.test(encoded))) return invalidImage();
    const source=Buffer.from(encoded,'base64');
    if(source.length>MAX_IMAGE_BYTES||source.toString('base64')!==encoded||!hasImageSignature(format,source)) return invalidImage();
    if(processing>=2) throw new PlaceReadError(503,'WP11_PROCESSING_BUSY','Đang xử lý ảnh khác. Thử lại yêu cầu này.');
    processing++;
    try {
        const raster=sharp(source,{failOn:'warning',limitInputPixels:maxEdge*maxEdge}).timeout({seconds:10});
        const meta=await raster.metadata();
        if(meta.format!==format||(meta.pages??1)!==1||!meta.width||!meta.height||meta.width>maxEdge||meta.height>maxEdge) return invalidImage();
        raster.autoOrient().toColourspace('srgb');
        if(format==='png') raster.png();
        else if(format==='jpeg') raster.jpeg({quality:85});
        else raster.webp({quality:82});
        const {data:bytes,info}=await raster.toBuffer({resolveWithObject:true});
        if(!bytes.length||bytes.length>MAX_IMAGE_BYTES||info.format!==format) return invalidImage();
        return {bytes,sourceSha256:assetDigest(source),sha256:assetDigest(bytes),mimeType:`image/${format}`,
            sizeBytes:bytes.length,width:info.width,height:info.height};
    } catch {
        return invalidImage();
    } finally {
        processing--;
    }
}

export async function deriveAssetThumbnail(source:Pick<AssetImage,'bytes'|'sha256'|'width'|'height'|'mimeType'>,
    {crop,maxWidth,maxHeight}:AssetThumbnailTransform):Promise<AssetImage> {
    if(crop&&(crop.left+crop.width>source.width||crop.top+crop.height>source.height)) {
        invalid('Vùng cắt phải nằm trong kích thước ảnh đã xử lý.');
    }
    if(processing>=2) throw new PlaceReadError(503,'WP11_PROCESSING_BUSY','Đang xử lý ảnh khác. Thử lại yêu cầu này.');
    processing++;
    try {
        const raster=sharp(source.bytes,{failOn:'warning',limitInputPixels:maxEdge*maxEdge}).timeout({seconds:10});
        const meta=await raster.metadata();
        if(`image/${meta.format}`!==source.mimeType||(meta.pages??1)!==1||
            meta.width!==source.width||meta.height!==source.height) {
            throw new PlaceReadError(409,'WP11_CONTENT_INTEGRITY','Kích thước hoặc định dạng ảnh nguồn không khớp.');
        }
        if(crop) raster.extract(crop);
        const {data:bytes,info}=await raster.resize({
            width:maxWidth,height:maxHeight,fit:'inside',withoutEnlargement:true
        }).toColourspace('srgb').png().toBuffer({resolveWithObject:true});
        if(!bytes.length||bytes.length>MAX_IMAGE_BYTES) return invalidImage();
        return {bytes,sourceSha256:source.sha256,sha256:assetDigest(bytes),mimeType:'image/png',
            sizeBytes:bytes.length,width:info.width,height:info.height};
    } catch(error) {
        if(error instanceof PlaceReadError) throw error;
        throw new PlaceReadError(409,'WP11_CONTENT_INTEGRITY','Không thể đọc ảnh nguồn đã xử lý.');
    } finally {
        processing--;
    }
}
