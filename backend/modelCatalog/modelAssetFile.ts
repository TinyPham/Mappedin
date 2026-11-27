import {createHash} from 'node:crypto';
import {ReleaseError, uuid} from '../releases/manifest';

const {validateBytes}=require('gltf-validator');
export const MODEL_MAX_BYTES=8*1024*1024;
const budget={bytes:5*1024*1024,triangles:50000,drawCalls:100,textureEdge:2048};
const codecExtensions=new Set(['KHR_draco_mesh_compression','EXT_meshopt_compression','KHR_texture_basisu','EXT_texture_webp','MSFT_texture_dds']);
const hash=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const bad=(message:string):never=>{throw new ReleaseError(400,'WP11_MODEL_INVALID',message);};
const object=(value:unknown):value is Record<string,any>=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const array=(value:unknown):any[]=>Array.isArray(value)?value:[];
const metric=(value:unknown):number|null=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:null;

function decodeFile(value:unknown) {
    if(typeof value!=='string'||value.length>4*Math.ceil(MODEL_MAX_BYTES/3)+50) return bad('Model vượt quá 8 MiB.');
    const match=/^data:model\/(gltf-binary|gltf\+json);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if(!match||match[2].length%4!==0) return bad('Cần model GLB hoặc glTF dạng base64.');
    const bytes=Buffer.from(match[2],'base64');
    if(!bytes.length||bytes.length>MODEL_MAX_BYTES||bytes.toString('base64')!==match[2]) return bad('Model lỗi hoặc quá 8 MiB.');
    const format: 'glb' | 'gltf'=match[1]==='gltf-binary'?'glb':'gltf';
    const binary=bytes.length>=12&&bytes.readUInt32LE(0)===0x46546c67;
    if(binary!==(format==='glb')) return bad('Định dạng model và nội dung không khớp.');
    let json=bytes;
    if(binary) {
        if(bytes.length<24||bytes.readUInt32LE(4)!==2||bytes.readUInt32LE(8)!==bytes.length) return bad('Header GLB không hợp lệ.');
        let offset=12;
        while(offset<bytes.length) {
            if(offset+8>bytes.length) return bad('GLB bị cắt.');
            const length=bytes.readUInt32LE(offset);
            const type=bytes.readUInt32LE(offset+4);
            if(length%4||length>bytes.length-offset-8||(offset===12)!==(type===0x4e4f534a)) return bad('Chunk GLB không hợp lệ.');
            if(offset===12) json=bytes.subarray(offset+8,offset+8+length);
            offset+=8+length;
        }
    }
    let document:unknown;
    try {document=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(json));}
    catch {return bad('JSON glTF không hợp lệ.');}
    if(!object(document)||document.asset?.version!=='2.0') return bad('Chỉ hỗ trợ glTF 2.0.');
    return {bytes,format,document};
}

export type ModelAssetReport=Awaited<ReturnType<typeof inspectModelAsset>>['report'];
let validations=0;
export async function inspectModelAsset(value:unknown) {
    const {bytes,format,document}=decodeFile(value);
    const externalReferences:string[]=[];
    const resources={buffers:array(document.buffers).length,images:array(document.images).length};
    for(const kind of ['buffers','images'] as const) {
        const allowed=kind==='buffers'?/^data:application\/(?:octet-stream|gltf-buffer);base64,[A-Za-z0-9+/]+={0,2}$/:
            /^data:image\/(?:png|jpeg|webp|ktx2);base64,[A-Za-z0-9+/]+={0,2}$/;
        array(document[kind]).forEach((resource,index)=>{
            if(object(resource)&&Object.prototype.hasOwnProperty.call(resource,'uri')&&
                (typeof resource.uri!=='string'||!allowed.test(resource.uri))) externalReferences.push(`/${kind}/${index}/uri`);
        });
    }
    const extensions=[...new Set([...array(document.extensionsUsed),...array(document.extensionsRequired)]
        .filter(extension=>typeof extension==='string'&&/^\w{1,80}$/.test(extension)))].sort();
    const resourceManifest={...resources,extensions:extensions.slice(0,40),codecExtensions:extensions.filter(ext=>codecExtensions.has(ext)),
        externalReferences:externalReferences.slice(0,20),externalReferenceCount:externalReferences.length};
    if(externalReferences.length) return bad('Model còn tham chiếu file hoặc URL ngoài. Hãy đóng gói toàn bộ tài nguyên vào GLB/glTF.');
    if(validations>=2) throw new ReleaseError(503,'WP11_MODEL_BUSY','Đang kiểm tra model khác.');
    validations++;
    try {
        const result=await validateBytes(new Uint8Array(bytes),{format,maxIssues:20,writeTimestamp:false,
            externalResourceFunction:async()=>{throw Error('MODEL_EXTERNAL_REFERENCE');}});
        const info=result.info??{};
        const validation={errors:result.issues.numErrors,warnings:result.issues.numWarnings,
            codes:[...new Set(array(result.issues.messages).map(msg=>msg.code).filter(code=>typeof code==='string'&&/^[A-Z0-9_]{1,80}$/.test(code)))].slice(0,20)};
        const images=array(info.resources).map(item=>item.image).filter(Boolean);
        const edges=images.map(image=>Math.max(image.width,image.height));
        const textureEdge=resources.images===0?0:edges.length>=resources.images&&edges.every(edge=>metric(edge)!==null&&edge>0)
            ?Math.max(...edges):null;
        const metrics={bytes:bytes.length,triangles:metric(info.totalTriangleCount),drawCalls:metric(info.drawCallCount),textureEdge};
        const exceeded=Object.entries(budget).filter(([key,max])=>metrics[key as keyof typeof metrics]!==null&&
            metrics[key as keyof typeof metrics]>max).map(([key])=>key);
        const unknown=Object.keys(budget).filter(key=>metrics[key as keyof typeof metrics]===null);
        const status=validation.errors?'invalid':validation.warnings||exceeded.length||unknown.length||resourceManifest.codecExtensions.length?'review':'checked';
        return {bytes,sha256:hash(bytes),format,report:{format,status,sizeBytes:bytes.length,resources:resourceManifest,
            validation,metrics,budget:{limits:budget,exceeded,unknown},publishAllowed:false}};
    }catch(error) {
        if(error instanceof ReleaseError) throw error;
        return bad('Khronos glTF Validator không đọc được model.');
    }finally {validations--;}
}

export function validateModelUpload(value:unknown) {
    if(!object(value)||Object.keys(value).some(key=>!['assetId','expectedRevision','label','originalFilename','licenseNote','file','idempotencyKey'].includes(key))||
        ['assetId','expectedRevision','label','originalFilename','licenseNote','file','idempotencyKey'].some(key=>!Object.prototype.hasOwnProperty.call(value,key))) {
        return bad('Yêu cầu tải model thiếu trường.');
    }
    const text=(key:string,max:number)=>{
        const str=value[key];
        if(typeof str!=='string'||!str.trim()||str.length>max||/[\u0000-\u001f\u007f]/.test(str)) return bad(`${key} không hợp lệ.`);
        return str.trim();
    };
    const filename=text('originalFilename',200);
    if(/[\\/]/.test(filename)||!/^.+\.(glb|gltf)$/i.test(filename)) return bad('Tên tệp cần có đuôi GLB hoặc glTF.');
    if(typeof value.expectedRevision!=='number'||!Number.isInteger(value.expectedRevision)||value.expectedRevision<0||
        value.expectedRevision>=2147483647) return bad('Phiên bản yêu cầu không hợp lệ.');
    const assetId=value.assetId===null?null:uuid(value.assetId);
    if((assetId===null)!==(value.expectedRevision===0)) return bad('Phiên bản và assetId không khớp.');
    return {assetId,expectedRevision:value.expectedRevision,label:text('label',160),originalFilename:filename,
        licenseNote:text('licenseNote',500),file:value.file,idempotencyKey:uuid(value.idempotencyKey)};
}
