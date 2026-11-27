import {randomUUID} from 'node:crypto';
import type sql from 'mssql';
import {hashJson,ReleaseError} from '../releases/manifest';
import {assetDigest} from '../assets/assetLibraryImage';
import {assetBytesForInsert, readAssetObjectBytes} from '../assets/assetObjectContent';
import type {ModelAssetReport} from './modelAssetFile';

type Types=typeof import('mssql');
type ModelData={bytes:Buffer;sha256:string;format:'glb'|'gltf';report:ModelAssetReport};
type Input={assetId:string|null;expectedRevision:number;label:string;originalFilename:string;licenseNote:string;idempotencyKey:string};
type Row={assetId:string;revision:number;label:string;originalFilename:string;licenseNote:string;sha256:string;
    format:'glb'|'gltf';sizeBytes:number;reportJson:string;uploadedBy:string;createdAt:Date;
    decision:'approve'|'reject'|null;note:string|null;actor:string|null;reviewedAt:Date|null};

const columns=`r.AssetId AS assetId,r.Revision AS revision,r.Label AS label,r.OriginalFilename AS originalFilename,
    r.LicenseNote AS licenseNote,r.Sha256 AS sha256,r.Format AS format,r.SizeBytes AS sizeBytes,
    r.ReportJson AS reportJson,r.UploadedBy AS uploadedBy,r.CreatedAt AS createdAt,
    v.Decision AS decision,v.Note AS note,v.Actor AS actor,v.ReviewedAt AS reviewedAt`;
const join=`FROM dbo.PortalModelAssetRevisions r LEFT JOIN dbo.PortalModelAssetReviews v
    ON v.AssetId=r.AssetId AND v.Revision=r.Revision`;
const conflict=(code:string,message:string):never=>{throw new ReleaseError(409,code,message);};

export async function assertModelAssetSchema(tx:sql.Transaction) {
    const [schema]=(await tx.request().query(`SELECT OBJECT_ID(N'dbo.PortalModelAssetHeads',N'U') AS heads,
        OBJECT_ID(N'dbo.PortalModelAssetRevisions',N'U') AS revisions,
        OBJECT_ID(N'dbo.PortalModelAssetReviews',N'U') AS reviews;`)).recordset;
    if(!schema?.heads||!schema.revisions||!schema.reviews) {
        throw new ReleaseError(503,'WP11_MODEL_SCHEMA_REQUIRED','Apply the staging model assets migration.');
    }
}

function view(row:Row) {
    let report:ModelAssetReport;
    try {report=JSON.parse(row.reportJson);}
    catch {return conflict('WP11_MODEL_INTEGRITY','Stored model report is invalid.');}
    return {assetId:row.assetId.toLowerCase(),revision:row.revision,label:row.label,originalFilename:row.originalFilename,
        licenseNote:row.licenseNote,sha256:row.sha256,format:row.format,sizeBytes:row.sizeBytes,
        report,uploadedBy:row.uploadedBy,createdAt:row.createdAt.toISOString(),
        status:row.decision==='approve'?'ready':row.decision==='reject'?'rejected':'quarantined',
        review:row.decision?{decision:row.decision,note:row.note,actor:row.actor,reviewedAt:row.reviewedAt?.toISOString()}:null,
        publicRuntimeAllowed:false};
}

async function get(tx:sql.Transaction,types:Types,id:string,revision:number) {
    const [row]=(await tx.request().input('id',types.UniqueIdentifier,id).input('revision',types.Int,revision)
        .query<Row>(`SELECT ${columns} ${join} WHERE r.AssetId=@id AND r.Revision=@revision;`)).recordset;
    if(!row) throw new ReleaseError(404,'WP11_MODEL_NOT_FOUND','Model asset revision was not found.');
    return view(row);
}

export async function listModelAssets(tx:sql.Transaction,types:Types) {
    const {recordset}=await tx.request().query<Row>(`SELECT TOP (100) ${columns} ${join}
        JOIN dbo.PortalModelAssetHeads h ON h.AssetId=r.AssetId AND h.LatestRevision=r.Revision
        ORDER BY r.CreatedAt DESC,r.AssetId;`);
    return {mode:'staging-model-assets',assets:recordset.map(view),publicRuntimeAllowed:false};
}

export async function getModelAssetHistory(tx:sql.Transaction,types:Types,id:string) {
    const {recordset}=await tx.request().input('id',types.UniqueIdentifier,id).query<Row>(`
        SELECT ${columns} ${join} WHERE r.AssetId=@id ORDER BY r.Revision DESC;`);
    if(!recordset.length) throw new ReleaseError(404,'WP11_MODEL_NOT_FOUND','Model asset not found.');
    return {mode:'staging-model-assets',assetId:id,revisions:recordset.map(view),publicRuntimeAllowed:false};
}

export async function getModelAssetBytes(tx:sql.Transaction,types:Types,id:string,revision:number) {
    const [row]=(await tx.request().input('id',types.UniqueIdentifier,id).input('revision',types.Int,revision)
        .query<{bytes:Buffer;sha256:string;format:'glb'|'gltf';sizeBytes:number}>(`
            SELECT Bytes AS bytes,Sha256 AS sha256,Format AS format,SizeBytes AS sizeBytes
            ${join} WHERE r.AssetId=@id AND r.Revision=@revision AND (v.Decision IS NULL OR v.Decision='approve');`)).recordset;
    if(!row) throw new ReleaseError(404,'WP11_MODEL_NOT_FOUND','Model asset unavailable.');
    const bytes=await readAssetObjectBytes(tx,row);
    if(!Buffer.isBuffer(bytes)||row.sizeBytes!==bytes.length||assetDigest(bytes)!==row.sha256) {
        return conflict('WP11_MODEL_INTEGRITY','Model bytes failed SHA-256 integrity check.');
    }
    return {...row,bytes};
}

export async function uploadModelAsset(tx:sql.Transaction,types:Types,input:Input,model:ModelData,actor:string) {
    const requestHash=hashJson({input:{...input,idempotencyKey:undefined},sha256:model.sha256,actor});
    const [replay]=(await tx.request().input('requestId',types.UniqueIdentifier,input.idempotencyKey).query<{
        assetId:string;revision:number;requestHash:string}>(`
        SELECT AssetId AS assetId,Revision AS revision,UploadRequestSha256 AS requestHash
        FROM dbo.PortalModelAssetRevisions WHERE UploadRequestId=@requestId;`)).recordset;
    if(replay) {
        if(replay.requestHash!==requestHash) return conflict('WP11_MODEL_REQUEST_CONFLICT','Request ID was reused with other content.');
        return get(tx,types,replay.assetId,replay.revision);
    }
    const [usage]=(await tx.request().query<{total:number}>(`SELECT COALESCE(SUM(CONVERT(bigint,SizeBytes)),0) AS total
        FROM dbo.PortalModelAssetRevisions;`)).recordset;
    if(!Number.isSafeInteger(Number(usage?.total))||Number(usage.total)+model.bytes.length>256*1024*1024) {
        return conflict('WP11_MODEL_QUOTA','Model asset staging capacity is 256 MiB.');
    }
    const assetId=input.assetId??randomUUID();
    const revision=input.expectedRevision+1;
    if(revision>100) return conflict('WP11_MODEL_REVISION_LIMIT','Model asset reached 100 revisions.');
    if(input.assetId) {
        const updated=await tx.request().input('id',types.UniqueIdentifier,assetId)
            .input('expected',types.Int,input.expectedRevision).input('revision',types.Int,revision)
            .query(`UPDATE dbo.PortalModelAssetHeads SET LatestRevision=@revision
                WHERE AssetId=@id AND LatestRevision=@expected;`);
        if(updated.rowsAffected[0]!==1) return conflict('WP11_MODEL_REVISION_CONFLICT','Model asset revision changed.');
    } else {
        await tx.request().input('id',types.UniqueIdentifier,assetId)
            .query(`INSERT dbo.PortalModelAssetHeads(AssetId,LatestRevision) VALUES (@id,1);`);
    }
    const bytes=await assetBytesForInsert(tx,model.sha256,model.bytes);
    await tx.request().input('id',types.UniqueIdentifier,assetId).input('revision',types.Int,revision)
        .input('label',types.NVarChar(160),input.label).input('filename',types.NVarChar(200),input.originalFilename)
        .input('license',types.NVarChar(500),input.licenseNote).input('sha',types.Char(64),model.sha256)
        .input('format',types.VarChar(4),model.format).input('size',types.Int,model.bytes.length)
        .input('report',types.NVarChar(types.MAX),JSON.stringify(model.report))
        .input('bytes',types.VarBinary(types.MAX),bytes)
        .input('requestId',types.UniqueIdentifier,input.idempotencyKey).input('requestHash',types.Char(64),requestHash)
        .input('actor',types.NVarChar(200),actor).query(`INSERT dbo.PortalModelAssetRevisions
            (AssetId,Revision,Label,OriginalFilename,LicenseNote,Sha256,Format,SizeBytes,ReportJson,Bytes,
            UploadRequestId,UploadRequestSha256,UploadedBy)
            VALUES (@id,@revision,@label,@filename,@license,@sha,@format,@size,@report,@bytes,
            @requestId,@requestHash,@actor);`);
    return get(tx,types,assetId,revision);
}

export async function reviewModelAsset(tx:sql.Transaction,types:Types,id:string,revision:number,
    input:{decision:'approve'|'reject';note:string;expectedSha256:string;idempotencyKey:string},actor:string) {
    const requestHash=hashJson({id,revision,...input,idempotencyKey:undefined,actor});
    const [replay]=(await tx.request().input('requestId',types.UniqueIdentifier,input.idempotencyKey).query<{
        assetId:string;revision:number;requestHash:string}>(`
        SELECT AssetId AS assetId,Revision AS revision,RequestSha256 AS requestHash
        FROM dbo.PortalModelAssetReviews WHERE RequestId=@requestId;`)).recordset;
    if(replay) {
        if(replay.requestHash!==requestHash) return conflict('WP11_MODEL_REQUEST_CONFLICT','Review ID was reused with other content.');
        return get(tx,types,replay.assetId,replay.revision);
    }
    const current=await get(tx,types,id,revision);
    if(current.sha256!==input.expectedSha256) return conflict('WP11_MODEL_DIGEST_MISMATCH','Model asset SHA-256 changed.');
    if(current.review) return conflict('WP11_MODEL_REVIEWED','Model revision is already reviewed.');
    if(input.decision==='approve') {
        if(current.report.status!=='checked') return conflict('WP11_MODEL_NOT_READY','Khronos report or kiosk budget needs review.');
        await getModelAssetBytes(tx,types,id,revision);
    }
    await tx.request().input('id',types.UniqueIdentifier,id).input('revision',types.Int,revision)
        .input('decision',types.VarChar(8),input.decision).input('note',types.NVarChar(500),input.note)
        .input('actor',types.NVarChar(200),actor).input('requestId',types.UniqueIdentifier,input.idempotencyKey)
        .input('requestHash',types.Char(64),requestHash).query(`INSERT dbo.PortalModelAssetReviews
        (AssetId,Revision,Decision,Note,Actor,RequestId,RequestSha256)
        VALUES (@id,@revision,@decision,@note,@actor,@requestId,@requestHash);`);
    return get(tx,types,id,revision);
}
