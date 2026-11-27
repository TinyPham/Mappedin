import type sql from 'mssql';
import {exactKeys,hashJson,ReleaseError,uuid} from '../releases/manifest';
import {getModelAssetBytes,getModelAssetHistory} from './modelAssetRepository';
import {readModelTemplateVersion} from './modelTemplatesRepository';
import {emptyRuntimeConfigData} from '../runtimeConfig/runtimeConfigDraft';
import {assertRuntimeScopeReferences,readRuntimeConfigDraft} from '../runtimeConfig/runtimeConfigDraftRepository';
import {previewRuntimeConfig,validateRuntimeConfigData,type RuntimeConfigData} from '../runtimeConfig/runtimeConfig';

type Types=typeof import('mssql');
export type AssetRef={assetId:string;revision:number;sha256:string;format:'glb'|'gltf';sizeBytes:number};
export type TemplateRef={templateId:string;version:number;templateSha256:string;
    modelAsset:{assetId:string;revision:number;sha256:string}};
export type PublicationManifest={schemaVersion:1;assets:AssetRef[];templates:TemplateRef[];
    runtime:{draftRevision:number;dataSha256:string;data:RuntimeConfigData}};
type VersionRow={Revision:number;ExpectedRevision:number;RestoreRevision:number|null;
    ManifestJson:string;ManifestSha256:string;RequestId:string;RequestSha256:string;
    Actor:string;CreatedAt:Date};
type Command={expectedRevision:number}&(
    {action:'publish-asset';assetId:string;assetRevision:number;sha256:string}|
    {action:'publish-template';templateId:string;templateVersion:number;templateSha256:string}|
    {action:'publish-runtime';runtimeDraftRevision:number;runtimeSha256:string}|
    {action:'restore';restoreRevision:number});
type ApplyCommand=Command&{previewSha256:string;idempotencyKey:string};

const fail=(code:string,message:string):never=>{throw new ReleaseError(409,code,message);};
const initial=():PublicationManifest=>({schemaVersion:1,assets:[],templates:[],runtime:{draftRevision:0,
    data:emptyRuntimeConfigData(),dataSha256:hashJson(emptyRuntimeConfigData())}});
const sha=(value:unknown)=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
const revision=(value:unknown,max=1000000)=>Number.isSafeInteger(value)&&Number(value)>=0&&Number(value)<=max;

export function validatePublicationCommand(value:unknown):Command {
    exactKeys(value,['expectedRevision','action','assetId','assetRevision','sha256',
        'templateId','templateVersion','templateSha256','runtimeDraftRevision','runtimeSha256','restoreRevision']);
    const input=value as Record<string,unknown>;
    if(!revision(input.expectedRevision)||input.expectedRevision===1000000)
        throw new ReleaseError(400,'PUBLICATION_INVALID','Invalid expected publication revision.');
    if(input.action==='publish-asset') {
        exactKeys(input,['expectedRevision','action','assetId','assetRevision','sha256']);
        if(!revision(input.assetRevision,100)||Number(input.assetRevision)<1||!sha(input.sha256))
            throw new ReleaseError(400,'PUBLICATION_INVALID','An exact asset revision and SHA-256 are required.');
        return {action:'publish-asset',expectedRevision:Number(input.expectedRevision),
            assetId:uuid(input.assetId),assetRevision:Number(input.assetRevision),sha256:String(input.sha256)};
    }
    if(input.action==='publish-template') {
        exactKeys(input,['expectedRevision','action','templateId','templateVersion','templateSha256']);
        if(!revision(input.templateVersion,2147483646)||Number(input.templateVersion)<1||!sha(input.templateSha256))
            throw new ReleaseError(400,'PUBLICATION_INVALID','An exact template version and SHA-256 are required.');
        return {action:'publish-template',expectedRevision:Number(input.expectedRevision),
            templateId:uuid(input.templateId),templateVersion:Number(input.templateVersion),
            templateSha256:String(input.templateSha256)};
    }
    if(input.action==='publish-runtime') {
        exactKeys(input,['expectedRevision','action','runtimeDraftRevision','runtimeSha256']);
        if(!revision(input.runtimeDraftRevision,2147483646)||!sha(input.runtimeSha256))
            throw new ReleaseError(400,'PUBLICATION_INVALID','An exact runtime draft revision and SHA-256 are required.');
        return {action:'publish-runtime',expectedRevision:Number(input.expectedRevision),
            runtimeDraftRevision:Number(input.runtimeDraftRevision),runtimeSha256:String(input.runtimeSha256)};
    }
    if(input.action==='restore') {
        exactKeys(input,['expectedRevision','action','restoreRevision']);
        if(!revision(input.restoreRevision)||Number(input.restoreRevision)<1||Number(input.restoreRevision)>Number(input.expectedRevision))
            throw new ReleaseError(400,'PUBLICATION_INVALID','Select an earlier publication revision.');
        return {action:'restore',expectedRevision:Number(input.expectedRevision),restoreRevision:Number(input.restoreRevision)};
    }
    throw new ReleaseError(400,'PUBLICATION_INVALID','Unsupported publication operation.');
}

export function validatePublicationApply(value:unknown):ApplyCommand {
    exactKeys(value,['expectedRevision','action','assetId','assetRevision','sha256',
        'templateId','templateVersion','templateSha256','runtimeDraftRevision','runtimeSha256',
        'restoreRevision','previewSha256','idempotencyKey']);
    const input=value as Record<string,unknown>;
    if(!sha(input.previewSha256))
        throw new ReleaseError(400,'PUBLICATION_PREVIEW_REQUIRED','Review the publication preview before applying.');
    const {previewSha256,idempotencyKey,...command}=input;
    return {...validatePublicationCommand(command),previewSha256:String(previewSha256),idempotencyKey:uuid(idempotencyKey)};
}

export async function assertStagingPublicationSchema(tx:sql.Transaction) {
    const [state]=(await tx.request().query(`SELECT OBJECT_ID(N'dbo.PortalStagingPublicationHead',N'U') AS head,
        OBJECT_ID(N'dbo.PortalStagingPublicationVersions',N'U') AS versions;`)).recordset;
    if(!state?.head||!state.versions)
        throw new ReleaseError(503,'PUBLICATION_SCHEMA_REQUIRED','Apply the WP11-13 staging publication migration.');
}

function decode(row:VersionRow):PublicationManifest {
    try {
        const raw=JSON.parse(row.ManifestJson);
        exactKeys(raw,['schemaVersion','assets','templates','runtime']);
        exactKeys(raw.runtime,['draftRevision','dataSha256','data']);
        if(raw.schemaVersion!==1||!Array.isArray(raw.assets)||raw.assets.length>100||
            !revision(raw.runtime.draftRevision,2147483646)||!sha(raw.runtime.dataSha256)) throw Error('shape');
        const data=validateRuntimeConfigData(raw.runtime.data);
        if(hashJson(data)!==raw.runtime.dataSha256||hashJson(raw.runtime.data)!==raw.runtime.dataSha256)
            throw Error('runtime');
        const seen=new Set<string>();
        for(const item of raw.assets) {
            exactKeys(item,['assetId','revision','sha256','format','sizeBytes']);
            if(uuid(item.assetId)!==item.assetId||!revision(item.revision,100)||item.revision<1||
                !sha(item.sha256)||!['glb','gltf'].includes(item.format)||
                !Number.isSafeInteger(item.sizeBytes)||item.sizeBytes<1||item.sizeBytes>8388608||
                seen.has(`${item.assetId}:${item.revision}`)) throw Error('asset');
            seen.add(`${item.assetId}:${item.revision}`);
        }
        if(raw.assets.some((item:AssetRef,index:number)=>index>0&&(
            raw.assets[index-1].assetId>item.assetId||
            (raw.assets[index-1].assetId===item.assetId&&raw.assets[index-1].revision>=item.revision))))
            throw Error('order');
        if(raw.templates!==undefined) {
            if(!Array.isArray(raw.templates)||raw.templates.length>100) throw Error('templates');
            for(const [index,item] of raw.templates.entries()) {
                exactKeys(item,['templateId','version','templateSha256','modelAsset']);
                exactKeys(item.modelAsset,['assetId','revision','sha256']);
                if(uuid(item.templateId)!==item.templateId||!revision(item.version,2147483646)||item.version<1||
                    !sha(item.templateSha256)||uuid(item.modelAsset.assetId)!==item.modelAsset.assetId||
                    !revision(item.modelAsset.revision,100)||item.modelAsset.revision<1||
                    !sha(item.modelAsset.sha256)||
                    (index>0&&raw.templates[index-1].templateId>=item.templateId)) throw Error('template');
            }
        }
        // Historical schema v1 rows predate template publishing. Verify their original bytes first.
        if(hashJson(raw)!==row.ManifestSha256) throw Error('digest');
        return {...raw,templates:raw.templates??[]};
    } catch {
        return fail('PUBLICATION_INTEGRITY','Stored publication manifest failed validation.');
    }
}

async function head(tx:sql.Transaction) {
    const [row]=(await tx.request().query<{Revision:number}>(`
        SELECT Revision FROM dbo.PortalStagingPublicationHead WHERE SiteId=N'default';`)).recordset;
    if(!row||!revision(row.Revision)) return fail('PUBLICATION_INTEGRITY','Publication head is missing or invalid.');
    return row.Revision;
}

async function version(tx:sql.Transaction,types:Types,number:number) {
    const [row]=(await tx.request().input('revision',types.Int,number).query<VersionRow>(`
        SELECT * FROM dbo.PortalStagingPublicationVersions WHERE SiteId=N'default' AND Revision=@revision;`)).recordset;
    if(!row) throw new ReleaseError(404,'PUBLICATION_NOT_FOUND','Publication revision was not found.');
    if(row.Revision!==number)
        return fail('PUBLICATION_INTEGRITY','Stored publication revision does not match the requested revision.');
    return {row,manifest:decode(row)};
}

async function verifiedAsset(tx:sql.Transaction,types:Types,id:string,number:number,digest:string):Promise<AssetRef> {
    const history=await getModelAssetHistory(tx,types,id);
    const entry=history.revisions.find(item=>item.revision===number);
    if(!entry||entry.status!=='ready'||entry.report.status!=='checked'||entry.sha256!==digest)
        return fail('PUBLICATION_ASSET_NOT_APPROVED','An approved model revision with the exact SHA-256 is required.');
    const bytes=await getModelAssetBytes(tx,types,id,number);
    if(bytes.sha256!==digest||bytes.sizeBytes!==entry.sizeBytes||bytes.format!==entry.format)
        return fail('PUBLICATION_ASSET_INTEGRITY','Model bytes do not match the approved reference.');
    return {assetId:id,revision:number,sha256:digest,format:entry.format,sizeBytes:entry.sizeBytes};
}

// Shared by the retention preview so its exact revision/approval/bytes checks
// stay aligned with the staging publication and download paths.
export async function verifyPublishedModelAsset(tx:sql.Transaction,types:Types,ref:AssetRef) {
    const actual=await verifiedAsset(tx,types,ref.assetId,ref.revision,ref.sha256);
    if(actual.format!==ref.format||actual.sizeBytes!==ref.sizeBytes)
        return fail('PUBLICATION_ASSET_INTEGRITY','Published model metadata changed.');
    return actual;
}

async function verifyAssets(tx:sql.Transaction,types:Types,manifest:PublicationManifest) {
    for(const ref of manifest.assets) {
        const actual=await verifiedAsset(tx,types,ref.assetId,ref.revision,ref.sha256);
        if(actual.format!==ref.format||actual.sizeBytes!==ref.sizeBytes)
            return fail('PUBLICATION_ASSET_INTEGRITY','Published asset metadata changed.');
    }
}

async function verifiedTemplate(tx:sql.Transaction,types:Types,id:string,number:number,digest:string,
    assets:AssetRef[]):Promise<TemplateRef> {
    const template=await readModelTemplateVersion(tx,types,id,number);
    if(template.versionSha256!==digest)
        return fail('PUBLICATION_TEMPLATE_INTEGRITY','Template revision SHA-256 does not match the saved version.');
    const model=template.modelAsset;
    if(!model||!assets.some(ref=>ref.assetId===model.assetId&&ref.revision===model.revision&&ref.sha256===model.sha256))
        return fail('PUBLICATION_TEMPLATE_ASSET_NOT_PINNED','Publish the approved GLB/glTF model asset revision before its template.');
    return {templateId:id,version:number,templateSha256:digest,modelAsset:model};
}

async function verifyTemplates(tx:sql.Transaction,types:Types,manifest:PublicationManifest) {
    for(const ref of manifest.templates) {
        const actual=await verifiedTemplate(tx,types,ref.templateId,ref.version,ref.templateSha256,manifest.assets);
        if(actual.modelAsset.assetId!==ref.modelAsset.assetId||
            actual.modelAsset.revision!==ref.modelAsset.revision||actual.modelAsset.sha256!==ref.modelAsset.sha256)
            return fail('PUBLICATION_TEMPLATE_INTEGRITY','Published template asset reference changed.');
    }
}

async function publishedManifest(tx:sql.Transaction,types:Types,number:number) {
    return number===0?initial():(await version(tx,types,number)).manifest;
}

async function candidate(tx:sql.Transaction,types:Types,command:Command) {
    const currentRevision=await head(tx);
    if(currentRevision!==command.expectedRevision)
        return fail('PUBLICATION_CONFLICT','Publication changed. Reload and review the new revision.');
    const previous=await publishedManifest(tx,types,currentRevision);
    let manifest:PublicationManifest;
    if(command.action==='publish-asset') {
        const asset=await verifiedAsset(tx,types,command.assetId,command.assetRevision,command.sha256);
        // A published template pins an exact asset revision. Keep that revision
        // available while a newer revision is published and the template is upgraded.
        const retained=previous.assets.filter(item=>item.assetId!==asset.assetId||(
            item.revision!==asset.revision&&previous.templates.some(template=>
                template.modelAsset.assetId===item.assetId&&
                template.modelAsset.revision===item.revision&&
                template.modelAsset.sha256===item.sha256)));
        manifest={...previous,assets:[...retained,asset].sort((left,right)=>
            left.assetId<right.assetId?-1:left.assetId>right.assetId?1:left.revision-right.revision)};
        if(manifest.assets.length>100)
            return fail('PUBLICATION_ASSET_LIMIT','A staging publication supports up to 100 pinned asset revisions.');
    } else if(command.action==='publish-template') {
        const template=await verifiedTemplate(tx,types,command.templateId,command.templateVersion,
            command.templateSha256,previous.assets);
        manifest={...previous,templates:[...previous.templates.filter(item=>item.templateId!==template.templateId),template]
            .sort((left,right)=>left.templateId<right.templateId?-1:left.templateId>right.templateId?1:0)};
        if(manifest.templates.length>100)
            return fail('PUBLICATION_TEMPLATE_LIMIT','A staging publication supports up to 100 model templates.');
    } else if(command.action==='publish-runtime') {
        // The WP13 draft app-lock serializes publication snapshots against draft edits.
        const [lock]=(await tx.request().query(`DECLARE @lock int;
            EXEC @lock=sys.sp_getapplock @Resource=N'WP13:site:default',@LockMode=N'Shared',
                @LockOwner=N'Transaction',@LockTimeout=15000;
            SELECT @lock AS status;`)).recordset;
        if(!lock||lock.status<0) return fail('PUBLICATION_BUSY','Runtime draft is being edited. Retry.');
        const draft=await readRuntimeConfigDraft(tx);
        const digest=hashJson(draft.data);
        if(draft.revision!==command.runtimeDraftRevision||digest!==command.runtimeSha256)
            return fail('PUBLICATION_RUNTIME_CONFLICT','Runtime draft changed. Reload and review it.');
        manifest={...previous,runtime:{draftRevision:draft.revision,dataSha256:digest,data:draft.data}};
    } else {
        manifest=(await version(tx,types,command.restoreRevision)).manifest;
    }
    if(hashJson(manifest)===hashJson(previous))
        return fail('PUBLICATION_NO_CHANGES','The selected content is already published on staging.');
    await verifyAssets(tx,types,manifest);
    await verifyTemplates(tx,types,manifest);
    if(command.action==='publish-runtime'||(command.action==='restore'&&
        manifest.runtime.dataSha256!==previous.runtime.dataSha256))
        await assertRuntimeScopeReferences(tx,manifest.runtime.data);
    return {manifest,manifestSha256:hashJson(manifest),previewSha256:hashJson({command,manifest})};
}

export async function previewStagingPublication(tx:sql.Transaction,types:Types,command:Command) {
    const result=await candidate(tx,types,command);
    return {mode:'staging-publications',publicRuntimeAllowed:false,expectedRevision:command.expectedRevision,
        ...result};
}

export async function readStagingPublications(tx:sql.Transaction,types:Types) {
    const currentRevision=await head(tx);
    const saved=currentRevision===0?null:await version(tx,types,currentRevision);
    const manifest=saved?.manifest??initial();
    const {recordset}=await tx.request().query<VersionRow>(`
        SELECT TOP (100) * FROM dbo.PortalStagingPublicationVersions WHERE SiteId=N'default'
        ORDER BY Revision DESC;`);
    for(const row of recordset) decode(row);
    return {mode:'staging-publications',publicRuntimeAllowed:false,revision:currentRevision,
        manifest,manifestSha256:saved?.row.ManifestSha256??hashJson(manifest),history:recordset.map(row=>({revision:row.Revision,
            expectedRevision:row.ExpectedRevision,restoreRevision:row.RestoreRevision,
            manifestSha256:row.ManifestSha256,actor:row.Actor,createdAt:row.CreatedAt.toISOString()}))};
}

// Retention must account for *every* publication, including revisions hidden
// by the ordinary history endpoint's TOP (100) display limit. Fail closed if
// the history is too large to examine in one bounded read.
export async function readCompletePublicationReferenceHistory(tx:sql.Transaction) {
    const currentRevision=await head(tx);
    const limit=5000;
    if(currentRevision>limit)
        return fail('PUBLICATION_RETENTION_LIMIT','Publication history exceeds the safe retention preview limit.');
    const {recordset}=await tx.request().query<VersionRow>(`
        SELECT TOP (5001) * FROM dbo.PortalStagingPublicationVersions WHERE SiteId=N'default'
        ORDER BY Revision ASC;`);
    if(recordset.length!==currentRevision)
        return fail('PUBLICATION_INTEGRITY','Publication history is incomplete.');
    return {currentRevision,history:recordset.map((row,index)=>{
        if(row.Revision!==index+1||row.ExpectedRevision!==index||
            (row.RestoreRevision!==null&&(!Number.isSafeInteger(row.RestoreRevision)||
                row.RestoreRevision<1||row.RestoreRevision>index)))
            return fail('PUBLICATION_INTEGRITY','Publication history sequence failed validation.');
        return {revision:row.Revision,manifestSha256:row.ManifestSha256,manifest:decode(row)};
    })};
}

export async function readStagingPublicationVersion(tx:sql.Transaction,types:Types,publicationRevision:number) {
    const saved=await version(tx,types,publicationRevision);
    return {mode:'staging-publications',publicRuntimeAllowed:false,revision:publicationRevision,
        manifest:saved.manifest,manifestSha256:saved.row.ManifestSha256};
}

export async function applyStagingPublication(tx:sql.Transaction,types:Types,input:ApplyCommand,actor:string) {
    const requestSha256=hashJson({input,actor});
    const [existing]=(await tx.request().input('id',types.UniqueIdentifier,input.idempotencyKey)
        .query<VersionRow>(`SELECT * FROM dbo.PortalStagingPublicationVersions WHERE RequestId=@id;`)).recordset;
    if(existing) {
        if(existing.RequestSha256!==requestSha256)
            return fail('PUBLICATION_REQUEST_CONFLICT','Request ID belongs to a different publication.');
        if(existing.Revision>await head(tx)) return fail('PUBLICATION_INTEGRITY','Invalid publication history.');
        return {revision:existing.Revision,manifest:decode(existing),manifestSha256:existing.ManifestSha256,
            replayed:true,publicRuntimeAllowed:false};
    }
    const {previewSha256,idempotencyKey,...command}=input;
    const reviewed=await candidate(tx,types,command);
    if(reviewed.previewSha256!==previewSha256)
        return fail('PUBLICATION_PREVIEW_REQUIRED','Publication preview changed. Review again.');
    const next=command.expectedRevision+1;
    await tx.request().input('revision',types.Int,next)
        .input('expected',types.Int,command.expectedRevision)
        .input('restore',types.Int,command.action==='restore'?command.restoreRevision:null)
        .input('manifest',types.NVarChar(types.MAX),JSON.stringify(reviewed.manifest))
        .input('sha',types.Char(64),reviewed.manifestSha256)
        .input('id',types.UniqueIdentifier,idempotencyKey)
        .input('requestSha',types.Char(64),requestSha256)
        .input('actor',types.NVarChar(200),actor).query(`
        INSERT dbo.PortalStagingPublicationVersions
            (SiteId,Revision,ExpectedRevision,RestoreRevision,ManifestJson,ManifestSha256,
             RequestId,RequestSha256,Actor)
        VALUES (N'default',@revision,@expected,@restore,@manifest,@sha,@id,@requestSha,@actor);`);
    const updated=await tx.request().input('expected',types.Int,command.expectedRevision)
        .input('revision',types.Int,next).query(`UPDATE dbo.PortalStagingPublicationHead
            SET Revision=@revision WHERE SiteId=N'default' AND Revision=@expected;`);
    if(updated.rowsAffected[0]!==1) return fail('PUBLICATION_CONFLICT','Publication revision changed.');
    return {revision:next,manifest:reviewed.manifest,manifestSha256:reviewed.manifestSha256,
        replayed:false,publicRuntimeAllowed:false};
}

export async function readPublishedAsset(tx:sql.Transaction,types:Types,
    publicationRevision:number,assetId:string,assetRevision:number) {
    const manifest=await publishedManifest(tx,types,publicationRevision);
    const ref=manifest.assets.find(item=>item.assetId===assetId&&item.revision===assetRevision);
    if(!ref) throw new ReleaseError(404,'PUBLICATION_ASSET_NOT_FOUND','Asset is not pinned in this publication.');
    const actual=await verifiedAsset(tx,types,assetId,assetRevision,ref.sha256);
    if(actual.sizeBytes!==ref.sizeBytes||actual.format!==ref.format)
        return fail('PUBLICATION_ASSET_INTEGRITY','Published model metadata mismatch.');
    return getModelAssetBytes(tx,types,assetId,assetRevision);
}

export async function readPublishedRuntime(tx:sql.Transaction,types:Types,publicationRevision:number) {
    const {row,manifest}=await version(tx,types,publicationRevision);
    const {runtime}=manifest;
    return {mode:'staging-published-runtime',publicRuntimeAllowed:false,
        publicationRevision,manifestSha256:row.ManifestSha256,
        runtimeDraftRevision:runtime.draftRevision,dataSha256:runtime.dataSha256,
        data:runtime.data,...previewRuntimeConfig(runtime.data)};
}

export async function readPublishedTemplate(tx:sql.Transaction,types:Types,publicationRevision:number,templateId:string) {
    const {row,manifest}=await version(tx,types,publicationRevision);
    const ref=manifest.templates.find(item=>item.templateId===templateId);
    if(!ref) throw new ReleaseError(404,'PUBLICATION_TEMPLATE_NOT_FOUND','Template is not pinned in this publication.');

    // Only return metadata covered by the template version digest.
    const {createdBy,createdAt,previewSha256,versionSha256,...template}=
        await readModelTemplateVersion(tx,types,templateId,ref.version);
    if(template.templateId!==templateId||template.version!==ref.version||versionSha256!==ref.templateSha256)
        return fail('PUBLICATION_TEMPLATE_INTEGRITY','Published template version does not match its manifest reference.');
    const model=template.modelAsset;
    if(!model||model.assetId!==ref.modelAsset.assetId||model.revision!==ref.modelAsset.revision||
        model.sha256!==ref.modelAsset.sha256)
        return fail('PUBLICATION_TEMPLATE_INTEGRITY','Published template asset reference changed.');
    const asset=manifest.assets.find(item=>item.assetId===model.assetId&&item.revision===model.revision&&
        item.sha256===model.sha256);
    if(!asset) return fail('PUBLICATION_TEMPLATE_ASSET_NOT_PINNED','Template asset is not pinned in this publication.');
    const modelAsset=await verifyPublishedModelAsset(tx,types,asset);

    return {mode:'staging-published-template',publicRuntimeAllowed:false,publicationRevision,
        manifestSha256:row.ManifestSha256,templateSha256:ref.templateSha256,template,modelAsset};
}
