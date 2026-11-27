import {randomUUID} from 'node:crypto';
import type sql from 'mssql';
import {PlaceReadError} from '../places/placeRepository';
import {hashJson} from '../releases/manifest';
import {assetBytesForInsert, readAssetObjectBytes} from './assetObjectContent';
import {assetDigest,deriveAssetThumbnail,type AssetImage,type AssetThumbnailTransform,type validateAssetDerivation,
    type validateAssetUpload,type validateAssetReview} from './assetLibraryImage';

const maxRevisions=100;
export const ASSET_LIBRARY_MAX_BYTES=256*1024*1024;
const notFound=()=>new PlaceReadError(404,'WP11_NOT_FOUND','Không tìm thấy phiên bản tài nguyên.');
const conflict=(code:string,message:string):never=>{throw new PlaceReadError(409,code,message);};

type SqlTypes=typeof import('mssql');
type AssetRow=Omit<AssetImage,'bytes'>&{
    assetId:string;kind:string;revision:number;label:string;originalFilename:string;licenseNote:string;altText:string;
    createdAt:Date;uploadedBy:string;decision:'approve'|'reject'|null;note:string|null;actor:string|null;reviewedAt:Date|null;
};

const revisionColumns=`r.AssetId AS assetId,h.Kind AS kind,r.Revision AS revision,r.Label AS label,
    r.OriginalFilename AS originalFilename,r.LicenseNote AS licenseNote,r.AltText AS altText,r.SourceSha256 AS sourceSha256,
    r.Sha256 AS sha256,r.MimeType AS mimeType,r.SizeBytes AS sizeBytes,r.Width AS width,r.Height AS height,
    r.CreatedAt AS createdAt,r.UploadedBy AS uploadedBy,v.Decision AS decision,v.Note AS note,v.Actor AS actor,v.ReviewedAt AS reviewedAt`;
const revisionJoin=`FROM dbo.PortalAssetLibraryHeads h
    JOIN dbo.PortalAssetLibraryRevisions r ON r.AssetId=h.AssetId
    LEFT JOIN dbo.PortalAssetLibraryReviews v ON v.AssetId=r.AssetId AND v.Revision=r.Revision`;

function revisionView({decision,note,actor,reviewedAt,createdAt,...row}:AssetRow) {
    return {...row,createdAt:createdAt.toISOString(),status:decision==='approve'?'ready':decision==='reject'?'rejected':'quarantined',
        review:decision?{decision,note,actor,reviewedAt:reviewedAt.toISOString()}:null};
}

export async function assertAssetLibrarySchema(tx:sql.Transaction) {
    const [schema]=(await tx.request().query(`SELECT OBJECT_ID(N'dbo.PortalAssetLibraryHeads',N'U') AS heads,
        OBJECT_ID(N'dbo.PortalAssetLibraryRevisions',N'U') AS revisions,
        OBJECT_ID(N'dbo.PortalAssetLibraryReviews',N'U') AS reviews;`)).recordset;
    if(!schema?.heads||!schema.revisions||!schema.reviews){
        throw new PlaceReadError(503,'WP11_SCHEMA_REQUIRED','Chưa áp dụng migration WP11 trên staging.');
    }
}

function atRevision(tx:sql.Transaction,types:SqlTypes,assetId:string,revision:number) {
    return tx.request().input('assetId',types.UniqueIdentifier,assetId).input('revision',types.Int,revision);
}

async function readRevision(tx:sql.Transaction,types:SqlTypes,assetId:string,revision:number) {
    const [row]=(await atRevision(tx,types,assetId,revision).query<AssetRow>(`SELECT ${revisionColumns} ${revisionJoin}
        WHERE r.AssetId=@assetId AND r.Revision=@revision;`)).recordset;
    if(!row) throw notFound();
    return revisionView(row);
}

export async function listAssetLibrary(tx:sql.Transaction,types:SqlTypes,{limit,offset}:{limit:number;offset:number}) {
    const [count]=(await tx.request().query<{total:number}>(`SELECT COUNT(*) AS total FROM dbo.PortalAssetLibraryHeads;`)).recordset;
    const {recordset}=await tx.request().input('limit',types.Int,limit).input('offset',types.Int,offset).query<AssetRow>(`
        SELECT ${revisionColumns} ${revisionJoin} WHERE r.Revision=h.LatestRevision
        ORDER BY h.AssetId OFFSET @offset ROWS FETCH NEXT @limit ROWS ONLY;`);
    return {mode:'staging-asset-library',assets:recordset.map(revisionView),total:count.total,limit,offset,publicRuntimeAllowed:false};
}

export async function getAssetHistory(tx:sql.Transaction,types:SqlTypes,assetId:string) {
    const {recordset}=await tx.request().input('assetId',types.UniqueIdentifier,assetId).query<AssetRow>(`
        SELECT ${revisionColumns} ${revisionJoin} WHERE h.AssetId=@assetId ORDER BY r.Revision DESC;`);
    if(!recordset.length) throw notFound();
    const revisions=recordset.map(revisionView);
    return {assetId,kind:revisions[0].kind,latestRevision:revisions[0].revision,revisions,publicRuntimeAllowed:false};
}

export async function getAssetPreview(tx:sql.Transaction,types:SqlTypes,assetId:string,revision:number) {
    const [row]=(await atRevision(tx,types,assetId,revision).query<Pick<AssetImage,'bytes'|'sha256'|'mimeType'|'sizeBytes'>>(`
        SELECT r.Bytes AS bytes,r.Sha256 AS sha256,r.MimeType AS mimeType,r.SizeBytes AS sizeBytes ${revisionJoin}
        WHERE r.AssetId=@assetId AND r.Revision=@revision AND (v.Decision IS NULL OR v.Decision=N'approve');`)).recordset;
    if(!row) throw notFound();
    const bytes=await readAssetObjectBytes(tx,row);
    if(!Buffer.isBuffer(bytes)||row.sizeBytes!==bytes.length||assetDigest(bytes)!==row.sha256){
        throw new PlaceReadError(409,'WP11_CONTENT_INTEGRITY','Tệp đã lưu không khớp mã kiểm tra nội dung.');
    }
    return {...row,bytes};
}

type Upload=ReturnType<typeof validateAssetUpload>;
type Review=ReturnType<typeof validateAssetReview>;
type Derivation=ReturnType<typeof validateAssetDerivation>;
type RequestRow={assetId:string;revision:number;requestSha256:string};
type RevisionMetadata=Pick<Upload,'kind'|'label'|'originalFilename'|'licenseNote'|'altText'>;

function requestReplay(row:RequestRow|undefined,requestSha256:string) {
    if(row&&row.requestSha256!==requestSha256){
        conflict('WP11_REQUEST_CONFLICT','Mã yêu cầu đã được dùng cho nội dung khác.');
    }
    return row;
}

export function assertAssetLibraryCapacity(stored:number|string|undefined,incoming:number) {
    const total=Number(stored);
    if(!Number.isSafeInteger(total)||total<0) {
        throw new PlaceReadError(409,'WP11_CONTENT_INTEGRITY','Không xác minh được dung lượng thư viện.');
    }
    if(total+incoming>ASSET_LIBRARY_MAX_BYTES) {
        throw new PlaceReadError(409,'WP11_STORAGE_LIMIT','Thư viện tài nguyên staging đã đạt giới hạn 256 MiB.');
    }
}

async function findAssetWriteReplay(tx:sql.Transaction,types:SqlTypes,idempotencyKey:string,requestSha256:string) {
    const [saved]=(await tx.request().input('requestId',types.UniqueIdentifier,idempotencyKey).query<RequestRow>(`
        SELECT AssetId AS assetId,Revision AS revision,UploadRequestSha256 AS requestSha256
        FROM dbo.PortalAssetLibraryRevisions WHERE UploadRequestId=@requestId;`)).recordset;
    return requestReplay(saved,requestSha256);
}

async function checkAssetWriteCapacity(tx:sql.Transaction,image:AssetImage) {
    const [usage]=(await tx.request().query<{total:number|string}>(`SELECT COALESCE(SUM(CONVERT(bigint,SizeBytes)),0) AS total
        FROM dbo.PortalAssetLibraryRevisions;`)).recordset;
    assertAssetLibraryCapacity(usage?.total,image.sizeBytes);
}

async function createAssetHead(tx:sql.Transaction,types:SqlTypes,assetId:string,kind:Upload['kind']) {
    await tx.request().input('assetId',types.UniqueIdentifier,assetId).input('kind',types.VarChar(16),kind).query(`
        INSERT dbo.PortalAssetLibraryHeads(AssetId,Kind,LatestRevision) VALUES (@assetId,@kind,1);`);
}

async function insertAssetRevision(tx:sql.Transaction,types:SqlTypes,assetId:string,revision:number,
    {label,originalFilename,licenseNote,altText}:RevisionMetadata,image:AssetImage,actor:string,
    idempotencyKey:string,requestSha256:string) {
    const bytes=await assetBytesForInsert(tx,image.sha256,image.bytes);
    await atRevision(tx,types,assetId,revision).input('requestId',types.UniqueIdentifier,idempotencyKey)
        .input('requestHash',types.Char(64),requestSha256).input('actor',types.NVarChar(200),actor)
        .input('label',types.NVarChar(160),label).input('filename',types.NVarChar(200),originalFilename)
        .input('license',types.NVarChar(500),licenseNote).input('alt',types.NVarChar(200),altText)
        .input('sourceHash',types.Char(64),image.sourceSha256).input('hash',types.Char(64),image.sha256)
        .input('mime',types.VarChar(20),image.mimeType).input('size',types.Int,image.sizeBytes)
        .input('width',types.Int,image.width).input('height',types.Int,image.height).input('bytes',types.VarBinary(types.MAX),bytes)
        .query(`INSERT dbo.PortalAssetLibraryRevisions(AssetId,Revision,Label,OriginalFilename,LicenseNote,AltText,SourceSha256,
            Sha256,MimeType,SizeBytes,Width,Height,Bytes,UploadRequestId,UploadRequestSha256,UploadedBy)
            VALUES (@assetId,@revision,@label,@filename,@license,@alt,@sourceHash,@hash,@mime,@size,@width,@height,@bytes,@requestId,@requestHash,@actor);`);
}

export async function saveAssetUpload(tx:sql.Transaction,types:SqlTypes,input:Upload,image:AssetImage,actor:string) {
    const {image:_,idempotencyKey,...metadata}=input;
    const requestSha256=hashJson({metadata,sourceSha256:image.sourceSha256,actor});
    const replay=await findAssetWriteReplay(tx,types,idempotencyKey,requestSha256);
    if(replay) return readRevision(tx,types,replay.assetId,replay.revision);
    await checkAssetWriteCapacity(tx,image);

    const {expectedRevision,kind}=metadata;
    const assetId=metadata.assetId??randomUUID();
    const revision=expectedRevision+1;
    if(metadata.assetId){
        const [head]=(await tx.request().input('assetId',types.UniqueIdentifier,assetId).query<{kind:string;revision:number}>(`
            SELECT Kind AS kind,LatestRevision AS revision FROM dbo.PortalAssetLibraryHeads WHERE AssetId=@assetId;`)).recordset;
        if(!head) throw notFound();
        if(head.revision!==expectedRevision||head.kind!==kind){
            return conflict('WP11_REVISION_CONFLICT','Tải lại tài nguyên và kiểm tra loại cùng phiên bản hiện tại.');
        }
        if(revision>maxRevisions) return conflict('WP11_REVISION_LIMIT','Đã đạt giới hạn phiên bản của tài nguyên.');
        const updated=await atRevision(tx,types,assetId,revision).input('previous',types.Int,expectedRevision).query(`
            UPDATE dbo.PortalAssetLibraryHeads SET LatestRevision=@revision WHERE AssetId=@assetId AND LatestRevision=@previous;`);
        if(updated.rowsAffected[0]!==1) return conflict('WP11_REVISION_CONFLICT','Phiên bản hiện tại đã thay đổi.');
    }else{
        await createAssetHead(tx,types,assetId,kind);
    }

    await insertAssetRevision(tx,types,assetId,revision,metadata,image,actor,idempotencyKey,requestSha256);
    return readRevision(tx,types,assetId,revision);
}

async function assertDerivativeSchema(tx:sql.Transaction) {
    const [schema]=(await tx.request().query(
        "SELECT OBJECT_ID(N'dbo.PortalAssetLibraryDerivatives',N'U') AS derivatives;"
    )).recordset;
    if(!schema?.derivatives) {
        throw new PlaceReadError(503,'WP11_SCHEMA_REQUIRED','Chưa áp dụng migration ảnh dẫn xuất WP11 trên staging.');
    }
}

type LineageRow={
    assetId:string;revision:number;parentAssetId:string;parentRevision:number;parentSha256:string;
    maxWidth:number;maxHeight:number;cropLeft:number|null;cropTop:number|null;cropWidth:number|null;cropHeight:number|null;
};

export async function getAssetLineage(tx:sql.Transaction,types:SqlTypes,assetId:string,revision:number) {
    await assertDerivativeSchema(tx);
    const [row]=(await atRevision(tx,types,assetId,revision).query<LineageRow>(`
        SELECT AssetId AS assetId,Revision AS revision,ParentAssetId AS parentAssetId,ParentRevision AS parentRevision,
            ParentSha256 AS parentSha256,MaxWidth AS maxWidth,MaxHeight AS maxHeight,
            CropLeft AS cropLeft,CropTop AS cropTop,CropWidth AS cropWidth,CropHeight AS cropHeight
        FROM dbo.PortalAssetLibraryDerivatives WHERE AssetId=@assetId AND Revision=@revision;`)).recordset;
    if(!row) throw notFound();
    const {cropLeft,cropTop,cropWidth,cropHeight,maxWidth,maxHeight,...identity}=row;
    const transform:AssetThumbnailTransform={maxWidth,maxHeight,crop:cropLeft===null?null:{
        left:cropLeft,top:cropTop,width:cropWidth,height:cropHeight
    }};
    return {...identity,transform};
}

export async function saveAssetDerivation(tx:sql.Transaction,types:SqlTypes,parentAssetId:string,parentRevision:number,
    input:Derivation,actor:string) {
    await assertDerivativeSchema(tx);
    const {expectedSha256,crop,maxWidth,maxHeight,label,altText,idempotencyKey}=input;
    const transform={crop,maxWidth,maxHeight};
    const requestSha256=hashJson({operation:'derive-thumbnail',parentAssetId,parentRevision,expectedSha256,transform,label,altText,actor});
    const replay=await findAssetWriteReplay(tx,types,idempotencyKey,requestSha256);
    if(replay) return readRevision(tx,types,replay.assetId,replay.revision);

    const parent=await readRevision(tx,types,parentAssetId,parentRevision);
    if(parent.status!=='ready') return conflict('WP11_SOURCE_NOT_READY','Chỉ tạo ảnh thu nhỏ từ phiên bản đã duyệt.');
    if(parent.sha256!==expectedSha256) return conflict('WP11_DIGEST_MISMATCH','Mã kiểm tra nội dung ảnh nguồn không khớp.');
    const canonical=await getAssetPreview(tx,types,parentAssetId,parentRevision);
    const image=await deriveAssetThumbnail({...canonical,width:parent.width,height:parent.height},transform);
    await checkAssetWriteCapacity(tx,image);

    const assetId=randomUUID();
    const revision=1;
    const metadata:RevisionMetadata={kind:'thumbnail',label,altText,originalFilename:'thumbnail.png',licenseNote:parent.licenseNote};
    await createAssetHead(tx,types,assetId,metadata.kind);
    await insertAssetRevision(tx,types,assetId,revision,metadata,image,actor,idempotencyKey,requestSha256);
    await atRevision(tx,types,assetId,revision)
        .input('parentAssetId',types.UniqueIdentifier,parentAssetId).input('parentRevision',types.Int,parentRevision)
        .input('parentSha256',types.Char(64),parent.sha256).input('maxWidth',types.Int,maxWidth).input('maxHeight',types.Int,maxHeight)
        .input('cropLeft',types.Int,crop?.left??null).input('cropTop',types.Int,crop?.top??null)
        .input('cropWidth',types.Int,crop?.width??null).input('cropHeight',types.Int,crop?.height??null)
        .query(`INSERT dbo.PortalAssetLibraryDerivatives(AssetId,Revision,ParentAssetId,ParentRevision,ParentSha256,
            MaxWidth,MaxHeight,CropLeft,CropTop,CropWidth,CropHeight)
            VALUES (@assetId,@revision,@parentAssetId,@parentRevision,@parentSha256,
                @maxWidth,@maxHeight,@cropLeft,@cropTop,@cropWidth,@cropHeight);`);
    return readRevision(tx,types,assetId,revision);
}

export async function reviewAssetRevision(tx:sql.Transaction,types:SqlTypes,assetId:string,revision:number,input:Review,actor:string) {
    const {decision,note,expectedSha256,idempotencyKey}=input;
    const requestSha256=hashJson({assetId,revision,decision,note,expectedSha256,actor});
    const [saved]=(await tx.request().input('requestId',types.UniqueIdentifier,idempotencyKey).query<RequestRow>(`
        SELECT AssetId AS assetId,Revision AS revision,RequestSha256 AS requestSha256
        FROM dbo.PortalAssetLibraryReviews WHERE RequestId=@requestId;`)).recordset;
    const replay=requestReplay(saved,requestSha256);
    if(replay) return readRevision(tx,types,replay.assetId,replay.revision);
    const current=await readRevision(tx,types,assetId,revision);
    if(current.sha256!==expectedSha256) return conflict('WP11_DIGEST_MISMATCH','Mã kiểm tra nội dung đã duyệt không khớp.');
    if(current.review) return conflict('WP11_REVIEWED','Phiên bản này đã được duyệt.');
    // Verify durable bytes inside the review transaction before marking them ready.
    if(decision==='approve') await getAssetPreview(tx,types,assetId,revision);
    await atRevision(tx,types,assetId,revision).input('decision',types.VarChar(8),decision).input('note',types.NVarChar(500),note)
        .input('actor',types.NVarChar(200),actor).input('requestId',types.UniqueIdentifier,idempotencyKey)
        .input('hash',types.Char(64),requestSha256).query(`INSERT dbo.PortalAssetLibraryReviews
            (AssetId,Revision,Decision,Note,Actor,RequestId,RequestSha256) VALUES (@assetId,@revision,@decision,@note,@actor,@requestId,@hash);`);
    return readRevision(tx,types,assetId,revision);
}
