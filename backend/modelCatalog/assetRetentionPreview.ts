import type sql from 'mssql';
import {ReleaseError,uuid} from '../releases/manifest';
import {getAssetPreview} from '../assets/assetLibraryRepository';
import type {TemplateVersion} from './modelTemplates';
import {readModelTemplateVersion} from './modelTemplatesRepository';
import {readActiveStagingPublicationLeases} from './stagingPublicationLeaseRepository';
import {readCompletePublicationReferenceHistory,verifyPublishedModelAsset} from './stagingPublicationRepository';

type Types=typeof import('mssql');
type AssetRevision={assetId:string;revision:number};
type AssetIdentity=AssetRevision&{sha256:string};
type ModelRow=AssetIdentity&{format:'glb'|'gltf';sizeBytes:number;decision:string|null};
type ImageRow=AssetIdentity&{kind:string;mimeType:string;sizeBytes:number;decision:string|null;
    parentAssetId:string|null;parentRevision:number|null;parentSha256:string|null};
type AssetNode={key:string;kind:'model'|'image';assetId:string;revision:number;sha256:string;
    format:string;libraryKind?:string;sizeBytes:number;reviewDecision:string|null;
    retention:'required'|'undetermined';eligibleForDeletion:false};
type Edge={from:string;to:string;relation:'publishes-model'|'publishes-template'|
    'template-model'|'template-thumbnail'|'derived-from'|'leases-publication'};
type V3ReleaseEdge={from:string;to:string;relation:'v3-release-image'};
type TemplateIdentity={templateId:string;version:number};
type TemplateNode=TemplateIdentity&{key:string;templateSha256:string;
    modelAssetKey:string|null;thumbnailAssetKey:string|null};
const v3ReleaseStates=['candidate','approved','scheduled','published'] as const;
type V3ReleaseState=typeof v3ReleaseStates[number];
type V3ReleasePin=AssetRevision&{siteId:string;releaseId:string;state:V3ReleaseState|null};
type V3ReleaseNode={key:string;siteId:string;releaseId:string;state:V3ReleaseState;images:string[]};

const LIMIT=5000;
const EDGE_LIMIT=20000;
const unknownCoverage=['draft-references','other-release-references'] as const;
const fail=(code:string,message:string):never=>{throw new ReleaseError(409,code,message);};
const modelKey=(ref:AssetRevision)=>`model:${ref.assetId.toLowerCase()}:${ref.revision}`;
const imageKey=(ref:AssetRevision)=>`image:${ref.assetId.toLowerCase()}:${ref.revision}`;
const templateKey=(id:string,version:number)=>`template:${id.toLowerCase()}:${version}`;

async function readV3ReleasePins(tx:sql.Transaction):Promise<V3ReleasePin[]|undefined> {
    // Compile the pin scan only after the optional V3 table is found on this database.
    const {recordset}=await tx.request().query<V3ReleasePin>(`
        IF OBJECT_ID(N'dbo.PortalV3ReleaseAssets',N'U') IS NOT NULL
            EXEC sys.sp_executesql N'
                SELECT TOP (${LIMIT+1}) COALESCE(r.SiteId,p.SiteId) AS siteId,p.ReleaseId AS releaseId,
                    r.State AS state,p.AssetId AS assetId,p.AssetRevision AS revision
                FROM dbo.PortalV3ReleaseAssets p LEFT JOIN dbo.PortalV3Releases r
                    ON p.SiteId=r.SiteId AND p.ReleaseId=r.ReleaseId
                WHERE r.State IN (${v3ReleaseStates.map(state=>`''${state}''`).join(',')}) OR r.ReleaseId IS NULL
                ORDER BY p.SiteId,p.ReleaseId,p.AssetId,p.AssetRevision;';`);
    if(recordset?.length>LIMIT)
        return fail('PUBLICATION_RETENTION_LIMIT','V3 release asset pins exceed the safe retention preview limit.');
    return recordset;
}

function inventoryNode(row:ModelRow|ImageRow,kind:'model'|'image'):AssetNode {
    if(uuid(row.assetId)!==row.assetId.toLowerCase()||!Number.isSafeInteger(row.revision)||row.revision<1||
        !/^[a-f0-9]{64}$/.test(row.sha256)||!Number.isSafeInteger(row.sizeBytes)||row.sizeBytes<1)
        return fail('PUBLICATION_RETENTION_INTEGRITY','Asset inventory contains an invalid revision or digest.');
    return {key:kind==='model'?modelKey(row):imageKey(row),kind,assetId:row.assetId.toLowerCase(),
        revision:row.revision,sha256:row.sha256,
        format:kind==='model'?(row as ModelRow).format:(row as ImageRow).mimeType,
        ...(kind==='image'?{libraryKind:(row as ImageRow).kind}:{}),
        sizeBytes:row.sizeBytes,reviewDecision:row.decision,
        retention:'undetermined',eligibleForDeletion:false};
}

/** A deliberately bounded, read-only graph. Missing coverage can never authorize GC. */
export async function previewPublishedAssetRetention(tx:sql.Transaction,types:Types) {
    const {currentRevision,history}=await readCompletePublicationReferenceHistory(tx);
    const {asOf,leases:activeLeases}=await readActiveStagingPublicationLeases(tx,types);
    const [schema]=(await tx.request().query<{derivatives:number|null}>(`
        SELECT OBJECT_ID(N'dbo.PortalAssetLibraryDerivatives',N'U') AS derivatives;`)).recordset;
    if(!schema?.derivatives)
        throw new ReleaseError(503,'PUBLICATION_RETENTION_SCHEMA_REQUIRED',
            'WP11 asset derivation lineage is required for a complete retention preview.');
    const {recordset:templateVersions}=await tx.request().query<TemplateIdentity>(`
        SELECT TOP (5001) TemplateId AS templateId,Version AS version
        FROM dbo.PortalModelTemplateVersions ORDER BY TemplateId,Version;`);
    if(templateVersions.length>LIMIT)
        return fail('PUBLICATION_RETENTION_LIMIT','Saved template history exceeds the safe retention preview limit.');
    const models=(await tx.request().query<ModelRow>(`
        SELECT TOP (5001) r.AssetId AS assetId,r.Revision AS revision,r.Sha256 AS sha256,
            r.Format AS format,r.SizeBytes AS sizeBytes,v.Decision AS decision
        FROM dbo.PortalModelAssetRevisions r LEFT JOIN dbo.PortalModelAssetReviews v
            ON v.AssetId=r.AssetId AND v.Revision=r.Revision
        ORDER BY r.AssetId,r.Revision;`)).recordset;
    const images=(await tx.request().query<ImageRow>(`
        SELECT TOP (5001) r.AssetId AS assetId,r.Revision AS revision,r.Sha256 AS sha256,
            h.Kind AS kind,r.MimeType AS mimeType,r.SizeBytes AS sizeBytes,v.Decision AS decision,
            d.ParentAssetId AS parentAssetId,d.ParentRevision AS parentRevision,d.ParentSha256 AS parentSha256
        FROM dbo.PortalAssetLibraryRevisions r
        JOIN dbo.PortalAssetLibraryHeads h ON h.AssetId=r.AssetId
        LEFT JOIN dbo.PortalAssetLibraryReviews v ON v.AssetId=r.AssetId AND v.Revision=r.Revision
        LEFT JOIN dbo.PortalAssetLibraryDerivatives d ON d.AssetId=r.AssetId AND d.Revision=r.Revision
        ORDER BY r.AssetId,r.Revision;`)).recordset;
    if(models.length+images.length>LIMIT)
        return fail('PUBLICATION_RETENTION_LIMIT','Asset inventory exceeds the safe retention preview limit.');
    const v3Pins=await readV3ReleasePins(tx);

    const nodes=new Map<string,AssetNode>();
    const imageRows=new Map<string,ImageRow>();
    for(const row of models) {
        const node=inventoryNode(row,'model');
        if(nodes.has(node.key)) return fail('PUBLICATION_RETENTION_INTEGRITY','Duplicate model revision in inventory.');
        nodes.set(node.key,node);
    }
    for(const row of images) {
        const node=inventoryNode(row,'image');
        if(nodes.has(node.key)) return fail('PUBLICATION_RETENTION_INTEGRITY','Duplicate image revision in inventory.');
        nodes.set(node.key,node);
        imageRows.set(node.key,row);
    }

    const edges:Edge[]=[];
    const v3ReleaseEdges:V3ReleaseEdge[]=[];
    const addEdge=(edge:Edge|V3ReleaseEdge)=>{
        if(edges.length+v3ReleaseEdges.length>=EDGE_LIMIT)
            return fail('PUBLICATION_RETENTION_LIMIT','Asset references exceed the safe retention preview limit.');
        if(edge.relation==='v3-release-image') v3ReleaseEdges.push(edge);
        else edges.push(edge);
    };
    const leaseKeys=new Set<string>();
    const leases=activeLeases.map(({expiresAtUtc,...lease})=>{
        const key=`lease:${lease.leaseId}`;
        const publication=history[lease.publicationRevision-1];
        if(leaseKeys.has(key)||!publication||publication.manifestSha256!==lease.manifestSha256)
            return fail('PUBLICATION_RETENTION_INTEGRITY','An active staging lease has an invalid publication binding.');
        leaseKeys.add(key);
        addEdge({from:key,to:`publication:${lease.publicationRevision}`,relation:'leases-publication'});
        return {key,...lease,expiresAtUtc:expiresAtUtc.toISOString()};
    });
    const retained=(key:string,digest:string)=>{
        const node=nodes.get(key);
        if(!node||node.sha256!==digest)
            return fail('PUBLICATION_RETENTION_INTEGRITY','A referenced asset revision or SHA-256 is missing from inventory.');
        node.retention='required';
        return node;
    };
    const verifiedModels=new Set<string>();
    const visitedImages=new Set<string>();
    const templates=new Map<string,TemplateNode>();

    async function retainImageTree(reference:AssetIdentity,published:boolean):Promise<string> {
        const lineage:Edge[]=[];
        const ancestors=new Set<string>();
        let cursor=reference;
        while(true) {
            const key=imageKey(cursor);
            const node=retained(key,cursor.sha256);
            if(visitedImages.has(key)) break;
            if(ancestors.has(key)) return fail('PUBLICATION_RETENTION_INTEGRITY','Image derivation contains a cycle.');
            ancestors.add(key);
            const row=imageRows.get(key);
            if(!row) return fail('PUBLICATION_RETENTION_INTEGRITY','Referenced image is missing from inventory.');
            if(published) {
                if(row.decision!=='approve')
                    return fail('PUBLICATION_RETENTION_INTEGRITY','Published image is missing approval.');
                const bytes=await getAssetPreview(tx,types,node.assetId,node.revision);
                if(bytes.sha256!==node.sha256||bytes.sizeBytes!==node.sizeBytes||bytes.mimeType!==row.mimeType)
                    return fail('PUBLICATION_RETENTION_INTEGRITY','Published image bytes or metadata changed.');
            }
            if(row.parentAssetId===null) {
                if(row.parentRevision!==null||row.parentSha256!==null)
                    return fail('PUBLICATION_RETENTION_INTEGRITY','Incomplete image derivation metadata.');
                break;
            }
            if(row.parentRevision===null||row.parentSha256===null)
                return fail('PUBLICATION_RETENTION_INTEGRITY','Incomplete image derivation parent.');
            cursor={assetId:row.parentAssetId,revision:row.parentRevision,sha256:row.parentSha256};
            lineage.push({from:key,to:imageKey(cursor),relation:'derived-from'});
        }
        for(const edge of lineage.reverse()) addEdge(edge);
        for(const key of ancestors) visitedImages.add(key);
        return imageKey(reference);
    }

    async function retainTemplate(template:TemplateVersion,published:boolean) {
        const {templateId,version,versionSha256,modelAsset,thumbnail}=template;
        const key=templateKey(templateId,version);
        let modelAssetKey:string|null=null;
        let thumbnailAssetKey:string|null=null;
        if(modelAsset) {
            modelAssetKey=retained(modelKey(modelAsset),modelAsset.sha256).key;
            addEdge({from:key,to:modelAssetKey,relation:'template-model'});
        }
        if(thumbnail) {
            if(imageRows.get(imageKey(thumbnail))?.kind!=='thumbnail')
                return fail('PUBLICATION_RETENTION_INTEGRITY','Referenced template thumbnail is missing or has the wrong kind.');
            thumbnailAssetKey=await retainImageTree(thumbnail,published);
            addEdge({from:key,to:thumbnailAssetKey,relation:'template-thumbnail'});
        }
        templates.set(key,{key,templateId,version,templateSha256:versionSha256,modelAssetKey,thumbnailAssetKey});
    }

    const publications=[] as {revision:number;manifestSha256:string;models:string[];templates:string[]}[];
    for(const entry of history) {
        const publicationKey=`publication:${entry.revision}`;
        const publishedModels:string[]=[];
        const publishedTemplates:string[]=[];
        for(const ref of entry.manifest.assets) {
            const key=modelKey(ref);
            retained(key,ref.sha256);
            if(!verifiedModels.has(key)) {
                await verifyPublishedModelAsset(tx,types,ref);
                verifiedModels.add(key);
            }
            addEdge({from:publicationKey,to:key,relation:'publishes-model'});
            publishedModels.push(key);
        }
        for(const ref of entry.manifest.templates) {
            const key=templateKey(ref.templateId,ref.version);
            const modelAssetKey=modelKey(ref.modelAsset);
            if(!entry.manifest.assets.some(asset=>asset.assetId===ref.modelAsset.assetId&&
                asset.revision===ref.modelAsset.revision&&asset.sha256===ref.modelAsset.sha256))
                return fail('PUBLICATION_RETENTION_INTEGRITY','A published template model is not pinned in its publication.');
            const prior=templates.get(key);
            if(prior!==undefined&&(prior.templateSha256!==ref.templateSha256||prior.modelAssetKey!==modelAssetKey))
                return fail('PUBLICATION_RETENTION_INTEGRITY','Published template reference changed between publications.');
            addEdge({from:publicationKey,to:key,relation:'publishes-template'});
            publishedTemplates.push(key);
            if(prior!==undefined) continue;
            const template=await readModelTemplateVersion(tx,types,ref.templateId,ref.version);
            if(template.versionSha256!==ref.templateSha256||!template.modelAsset||
                template.modelAsset.assetId!==ref.modelAsset.assetId||
                template.modelAsset.revision!==ref.modelAsset.revision||
                template.modelAsset.sha256!==ref.modelAsset.sha256)
                return fail('PUBLICATION_RETENTION_INTEGRITY','Published template reference does not match its pinned model.');
            await retainTemplate(template,true);
        }
        publications.push({revision:entry.revision,manifestSha256:entry.manifestSha256,
            models:publishedModels,templates:publishedTemplates});
    }
    const v3Releases=new Map<string,V3ReleaseNode>();
    const v3PinKeys=new Set<string>();
    for(const pin of v3Pins??[]) {
        const {siteId,state,revision}=pin;
        let releaseId:string,assetId:string;
        try {releaseId=uuid(pin.releaseId);assetId=uuid(pin.assetId);}
        catch {return fail('PUBLICATION_RETENTION_INTEGRITY','V3 release asset pin has an invalid identifier.');}
        if(typeof siteId!=='string'||!siteId.trim()||siteId.length>50||!state||!v3ReleaseStates.includes(state)||
            !Number.isSafeInteger(revision)||revision<1||revision>2147483647)
            return fail('PUBLICATION_RETENTION_INTEGRITY','V3 release asset pin has an invalid site, state or revision.');
        const key=`v3-release:${siteId}:${releaseId}`;
        const assetKey=imageKey({assetId,revision});
        const pinKey=`${key}:${assetKey}`;
        const row=imageRows.get(assetKey);
        const release:V3ReleaseNode=v3Releases.get(key)??{key,siteId,releaseId,state,images:[]};
        if(!row||release.state!==state||v3PinKeys.has(pinKey))
            return fail('PUBLICATION_RETENTION_INTEGRITY','V3 release asset pin is missing, duplicated or inconsistent.');
        v3PinKeys.add(pinKey);
        // V3 validates approved image bytes when it creates the candidate's pins.
        await retainImageTree(row,true);
        addEdge({from:key,to:assetKey,relation:'v3-release-image'});
        release.images.push(assetKey);
        v3Releases.set(key,release);
    }
    // Verified pins come first. Saved-only templates pin inventory and lineage without reading bytes.
    for(const {templateId,version} of templateVersions) {
        if(!templates.has(templateKey(templateId,version)))
            await retainTemplate(await readModelTemplateVersion(tx,types,templateId,version),false);
    }
    const templateNodes=[...templates.values()];
    const assets=[...nodes.values()].sort((a,b)=>a.key.localeCompare(b.key));
    return {mode:'staging-asset-retention-preview',readOnly:true,deletionAllowed:false,
        publicRuntimeAllowed:false,currentRevision,leaseAsOfUtc:asOf.toISOString(),coverage:{publications:'complete',
            inventory:'bounded-complete',templateVersions:'bounded-complete',
            activeStagingPublicationLeases:'bounded-complete',unresolved:[...unknownCoverage],
            ...(v3Pins!==undefined&&{v3ReleaseAssets:'bounded-complete'})},
        counts:{activeLeases:leases.length,publications:publications.length,templates:templateNodes.length,assets:assets.length,
            requiredAssets:assets.filter(node=>node.retention==='required').length,edges:edges.length,
            ...(v3Pins!==undefined&&{v3Releases:v3Releases.size})},
        leases,publications,templates:templateNodes,assets,edges,
        ...(v3Pins!==undefined&&{v3Releases:[...v3Releases.values()],v3ReleaseEdges})};
}
