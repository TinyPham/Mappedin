import type sql from 'mssql';
import {permitsPortalDatabase,portalDatabaseIdentityQuery} from '../portalV3/databasePolicy';
import {validatePlaceId,validateSourceScope} from './placeRepository';
import {PlaceContentError,projectPlaceContent,hashPlaceContent,applyContentChanges,validateContentChanges,
    validateContentPatch,type PlaceContent} from './placeContentModel';
import {readPlaceProfileRegistry,type PlaceProfileRegistryRead} from './placeProfileRegistry';
import {validateExtendedContent,applyProfileChanges,placeProfileCompleteness,resolveProfileText,type ExtendedContent} from './placeProfileRegistryModel';

export type PlaceContentRead = {placeId:string;source:PlaceContent;effective:PlaceContent;
    revision:number;baseHash:string;editable:true;overrides:Partial<PlaceContent>;extended:ExtendedContent;
    registry:PlaceProfileRegistryRead['registry'];registryRevision:number;capabilities:PlaceProfileRegistryRead['capabilities'];
    completeness:ReturnType<typeof placeProfileCompleteness>;localized:Record<string,Record<string,ReturnType<typeof resolveProfileText>>>};
export type PlaceContentState={view:PlaceContentRead;overrides:Partial<PlaceContent>;extended:ExtendedContent;
    sourceArtifactId:string;savedBaseHash:string|null;sourceDrift:boolean};

export async function assertPlaceContentStaging(tx:sql.Transaction) {
    const row=(await tx.request().query(
        portalDatabaseIdentityQuery())).recordset[0];
    if(!(await permitsPortalDatabase(tx,row)))
        throw new PlaceContentError(503,'STAGING_ONLY','WP06 requires an independent staging database.');
}

export async function withPlaceContentTransaction<T>(pool:sql.ConnectionPool,types:typeof import('mssql'),work:(tx:sql.Transaction)=>Promise<T>):Promise<T> {
    const tx=pool.transaction();
    await tx.begin(types.ISOLATION_LEVEL.SERIALIZABLE);
    try {
        // The guard, lock, reads, CAS and audit all use this one pinned connection.
        await assertPlaceContentStaging(tx);
        // Same lock order as WP05 candidate capture, including effective content.
        const lock=(await tx.request().query(`DECLARE @status int;
            EXEC @status=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'Exclusive',
                @LockOwner=N'Transaction',@LockTimeout=15000;
            SELECT @status AS lockStatus;`)).recordset[0];
        if(!lock || lock.lockStatus<0) throw new PlaceContentError(409,'CONTENT_BUSY','A staging content operation is in progress. Retry.');
        const schema=(await tx.request().query(`SELECT CASE WHEN
            OBJECT_ID(N'dbo.PortalPlaceContentOverrides',N'U') IS NOT NULL AND
            OBJECT_ID(N'dbo.PortalPlaceContentAudit',N'U') IS NOT NULL THEN 1 ELSE 0 END AS ready;`)).recordset[0];
        if(!schema?.ready) throw new PlaceContentError(503,'CONTENT_SCHEMA_NOT_READY','WP06 content migration is required.');
        const result=await work(tx);
        await tx.commit();return result;
    } catch(error) {await tx.rollback().catch(()=>{});throw error;}
}

export async function loadPlaceContentState(tx:sql.Transaction,types:typeof import('mssql'),placeId:string,sourceKey:string,
    options:{allowSourceDrift?:boolean}={}):Promise<PlaceContentState> {
    validatePlaceId(placeId);validateSourceScope(sourceKey);
    const profile=await readPlaceProfileRegistry(tx,types);
    const rows=(await tx.request().input('placeId',types.UniqueIdentifier,placeId)
        .input('sourceKey',types.NVarChar(150),sourceKey).query(`
        SELECT p.PlaceId,p.LegacyAreaListID,p.Lifecycle,s.SourceArtifactId,
            a.AreaListID AS SourceAreaListID,a.VN,a.EN,a.ZH,a.JA,a.KO,
            i.InformationVI,i.InformationEN,i.InformationZH,i.InformationJA,i.InformationKO,
            i.LocationDetail_VN,i.LocationDetail_EN,i.LocationDetail_ZH,i.LocationDetail_JA,i.LocationDetail_KO,
            i.Phone,i.OpeningHours
        FROM dbo.PortalPlaceRegistry p
        JOIN dbo.PortalGeometryBindingVersions g ON g.PlaceId=p.PlaceId AND g.IsCurrent=1
            AND g.VersionNo=1 AND g.ReleaseState=N'published'
        JOIN dbo.PortalSourceArtifacts s ON s.SourceArtifactId=g.SourceArtifactId
            AND s.SourceKey=@sourceKey AND s.IsPublished=1
        LEFT JOIN dbo.AreaList a ON a.AreaListID=p.LegacyAreaListID
        LEFT JOIN dbo.AreaInformation i ON i.AreaListID=a.AreaListID
        WHERE p.PlaceId=@placeId;`)).recordset;
    if(!rows.length) throw new PlaceContentError(404,'PLACE_NOT_FOUND','No stable Place exists in the selected source.');
    if(rows.length!==1) throw new PlaceContentError(409,'AMBIGUOUS_INFORMATION','Source information is ambiguous.');
    const row=rows[0];
    if(row.SourceAreaListID!==row.LegacyAreaListID || row.Lifecycle!=='published')
        throw new PlaceContentError(409,'SOURCE_PLACE_UNAVAILABLE','Source Place is unavailable for content editing.');
    const source=projectPlaceContent(row),baseHash=hashPlaceContent(source);
    const heads=(await tx.request().input('placeId',types.UniqueIdentifier,placeId)
        .input('sourceId',types.UniqueIdentifier,row.SourceArtifactId).query(`
        SELECT Revision,BaseContentHash,OverridesJson,ExtendedJson FROM dbo.PortalPlaceContentOverrides WITH (UPDLOCK,HOLDLOCK)
        WHERE SourceArtifactId=@sourceId AND PlaceId=@placeId;`)).recordset;
    const head=heads[0];
    let overrides:Partial<PlaceContent>={};
    let extended:ExtendedContent={locales:{},custom:{}};
    const sourceDrift=Boolean(head&&head.BaseContentHash!==baseHash);
    if(head) {
        if(sourceDrift&&!options.allowSourceDrift)
            throw new PlaceContentError(409,'SOURCE_CONTENT_DRIFT','Source text changed since this draft was saved; reconcile explicitly before editing.');
        try {
            const parsed=JSON.parse(head.OverridesJson);
            // An empty object is a valid persisted reset state, not a PATCH.
            overrides=parsed && Object.getPrototypeOf(parsed)===Object.prototype && Object.keys(parsed).length===0
                ? {} : validateContentChanges(parsed);
            if(!Number.isInteger(head.Revision) || head.Revision<1) throw Error('Invalid revision');
            extended=validateExtendedContent(JSON.parse(head.ExtendedJson),profile.registry);
        } catch {throw new PlaceContentError(409,'INVALID_CONTENT_STATE','Stored content override is invalid.');}
    }
    const effective=applyContentChanges(source,overrides);
    const view:PlaceContentRead={placeId:row.PlaceId.toLowerCase(),source,effective,revision:head?.Revision??0,baseHash,editable:true,
        overrides,extended,...profile,completeness:placeProfileCompleteness(effective,extended,profile.registry),localized:{}};
    const state:PlaceContentState={view,overrides,extended,sourceArtifactId:row.SourceArtifactId,savedBaseHash:head?.BaseContentHash??null,sourceDrift};
    state.view=projectPlaceContentState(state,overrides,extended);
    return state;
}

export function projectPlaceContentState(state:PlaceContentState,overrides:Partial<PlaceContent>,extended:ExtendedContent,revision=state.view.revision):PlaceContentRead {
    const effective=applyContentChanges(state.view.source,overrides),registry=state.view.registry;
    const localized:PlaceContentRead['localized']={};
    for(const locale of registry.locales) {
        localized[locale.code]={};
        for(const field of ['name','description','locationDetail'] as const)
            localized[locale.code][field]=resolveProfileText(effective,extended,registry,locale.code,field);
    }
    return {...state.view,effective,overrides,extended,revision,localized,
        completeness:placeProfileCompleteness(effective,extended,registry)};
}
export function preparePlaceContentPatch(state:PlaceContentState,body:unknown) {
    const patch=validateContentPatch(body),before=state.view;
    if(state.sourceDrift)throw new PlaceContentError(409,'SOURCE_CONTENT_DRIFT','Source text changed; reconcile explicitly before editing.');
    if(before.revision!==patch.expectedRevision)throw new PlaceContentError(409,'CONTENT_REVISION_CONFLICT','Content revision changed. Reload before saving.');
    if(before.baseHash!==patch.expectedBaseHash)throw new PlaceContentError(409,'SOURCE_CONTENT_DRIFT','Source content changed. Reload before saving.');
    if(patch.expectedRegistryRevision!==undefined&&patch.expectedRegistryRevision!==before.registryRevision)
        throw new PlaceContentError(409,'REGISTRY_REVISION_CONFLICT','Registry changed. Reload before saving.');
    const proposed=applyProfileChanges(state.overrides,state.extended,patch.changes,patch.extendedChanges,before.registry);
    if(JSON.stringify(proposed.overrides)===JSON.stringify(state.overrides)&&JSON.stringify(proposed.extended)===JSON.stringify(state.extended))
        throw new PlaceContentError(400,'EMPTY_CONTENT_CHANGE','The proposal does not change any saved content.');
    return {...proposed,changes:patch.extendedChanges===undefined?patch.changes:{changes:patch.changes,extendedChanges:patch.extendedChanges}};
}

export async function writePlaceContentState(tx:sql.Transaction,types:typeof import('mssql'),state:PlaceContentState,mutation:{
    overrides:Partial<PlaceContent>;extended:ExtendedContent;actor:string;changes:unknown;
    expectedRevision:number;expectedBaseHash:string;expectedRegistryRevision:number;allowRebase?:boolean
}):Promise<PlaceContentRead> {
    const before=state.view;
    if(typeof mutation.actor!=='string'||!mutation.actor.trim()||mutation.actor.length>200)
        throw new PlaceContentError(403,'CONTENT_ACTOR_REQUIRED','A verified admin actor is required.');
    if(mutation.expectedRevision!==before.revision)throw new PlaceContentError(409,'CONTENT_REVISION_CONFLICT','Content revision changed.');
    if(mutation.expectedBaseHash!==before.baseHash||state.sourceDrift&&!mutation.allowRebase)
        throw new PlaceContentError(409,'SOURCE_CONTENT_DRIFT','Source content changed. Explicit reconciliation is required.');
    const profile=await readPlaceProfileRegistry(tx,types);
    if(mutation.expectedRegistryRevision!==before.registryRevision||profile.registryRevision!==before.registryRevision)
        throw new PlaceContentError(409,'REGISTRY_REVISION_CONFLICT','Registry changed. Reload the proposal.');
    const overrides=Object.keys(mutation.overrides).length?validateContentChanges(mutation.overrides):{};
    const extended=validateExtendedContent(mutation.extended,profile.registry),revision=before.revision+1;
    if(!Number.isInteger(revision)||revision>2147483647)throw new PlaceContentError(409,'CONTENT_REVISION_EXHAUSTED','Content revision exhausted.');
    const result=await tx.request().input('placeId',types.UniqueIdentifier,before.placeId)
        .input('sourceId',types.UniqueIdentifier,state.sourceArtifactId)
        .input('expectedRevision',types.Int,before.revision).input('revision',types.Int,revision)
        .input('hash',types.Char(64),before.baseHash).input('savedHash',types.Char(64),state.savedBaseHash)
        .input('overrides',types.NVarChar(types.MAX),JSON.stringify(overrides))
        .input('extended',types.NVarChar(types.MAX),JSON.stringify(extended))
        .input('actor',types.NVarChar(200),mutation.actor).query(`
        DECLARE @v3Owned bit=0;
        IF OBJECT_ID(N'dbo.PortalV3Drafts',N'U') IS NOT NULL
            EXEC sys.sp_executesql N'SELECT @owned=CASE WHEN EXISTS(SELECT 1 FROM dbo.PortalV3Drafts
                WHERE SiteId=N''default'' AND Kind=''place'' AND EntityId=@id) THEN 1 ELSE 0 END',
                N'@id uniqueidentifier,@owned bit OUTPUT',@placeId,@v3Owned OUTPUT;
        IF @v3Owned=1 BEGIN SELECT -1 AS affected; RETURN; END;
        IF @expectedRevision=0
            INSERT dbo.PortalPlaceContentOverrides(SourceArtifactId,PlaceId,Revision,BaseContentHash,OverridesJson,ExtendedJson,UpdatedBy)
            SELECT @sourceId,@placeId,@revision,@hash,@overrides,@extended,@actor
            WHERE NOT EXISTS (SELECT 1 FROM dbo.PortalPlaceContentOverrides WITH (UPDLOCK,HOLDLOCK)
                WHERE SourceArtifactId=@sourceId AND PlaceId=@placeId);
        ELSE
            UPDATE dbo.PortalPlaceContentOverrides SET Revision=@revision,BaseContentHash=@hash,OverridesJson=@overrides,
                ExtendedJson=@extended,UpdatedBy=@actor,UpdatedAt=SYSUTCDATETIME()
            WHERE SourceArtifactId=@sourceId AND PlaceId=@placeId AND Revision=@expectedRevision AND BaseContentHash=@savedHash;
        SELECT @@ROWCOUNT AS affected;`);
    if(result.recordset[0]?.affected===-1)throw new PlaceContentError(409,'V3_PLACE_OWNED','Mở quản lý hồ sơ mới trong Khu vực & POI để chỉnh địa điểm này.');
    if(result.recordset[0]?.affected!==1)throw new PlaceContentError(409,'CONTENT_REVISION_CONFLICT','Content changed before the save completed.');
    await tx.request().input('placeId',types.UniqueIdentifier,before.placeId)
        .input('sourceId',types.UniqueIdentifier,state.sourceArtifactId).input('revision',types.Int,revision)
        .input('hash',types.Char(64),before.baseHash).input('actor',types.NVarChar(200),mutation.actor)
        .input('changes',types.NVarChar(types.MAX),JSON.stringify(mutation.changes))
        .input('before',types.NVarChar(types.MAX),JSON.stringify(state.overrides))
        .input('after',types.NVarChar(types.MAX),JSON.stringify(overrides))
        .input('beforeExtended',types.NVarChar(types.MAX),JSON.stringify(state.extended))
        .input('afterExtended',types.NVarChar(types.MAX),JSON.stringify(extended))
        .input('registryRevision',types.Int,profile.registryRevision)
        .input('previousHash',types.Char(64),state.savedBaseHash).query(`
        INSERT dbo.PortalPlaceContentAudit(SourceArtifactId,PlaceId,Revision,BaseContentHash,ChangesJson,
            BeforeOverridesJson,AfterOverridesJson,Actor,BeforeExtendedJson,AfterExtendedJson,RegistryRevision,PreviousBaseContentHash)
        VALUES(@sourceId,@placeId,@revision,@hash,@changes,@before,@after,@actor,@beforeExtended,@afterExtended,@registryRevision,@previousHash);`);
    return projectPlaceContentState(state,overrides,extended,revision);
}

export async function patchPlaceContentInTransaction(tx:sql.Transaction,types:typeof import('mssql'),id:string,sourceKey:string,body:unknown,actor:string) {
    const state=await loadPlaceContentState(tx,types,id,sourceKey),proposal=preparePlaceContentPatch(state,body);
    return writePlaceContentState(tx,types,state,{...proposal,actor,expectedRevision:state.view.revision,
        expectedBaseHash:state.view.baseHash,expectedRegistryRevision:state.view.registryRevision});
}

export function createPlaceContentService(pool:sql.ConnectionPool,types:typeof import('mssql'),options:{enabled:boolean}) {
    const scope=(placeId:unknown,sourceKey:unknown)=>{
        if(!options.enabled) throw new PlaceContentError(503,'WP06_DISABLED','WP06 staging editor is disabled.');
        return {id:validatePlaceId(placeId),key:validateSourceScope(sourceKey)};
    };
    return {
        async read(placeId:unknown,sourceKey:unknown):Promise<PlaceContentRead> {
            const {id,key}=scope(placeId,sourceKey);
            return withPlaceContentTransaction(pool,types,async tx=>(await loadPlaceContentState(tx,types,id,key)).view);
        },
        async patch(placeId:unknown,sourceKey:unknown,body:unknown,actor:unknown):Promise<PlaceContentRead> {
            const {id,key}=scope(placeId,sourceKey);validateContentPatch(body);
            if(typeof actor!=='string'||!actor.trim()||actor.length>200)
                throw new PlaceContentError(403,'CONTENT_ACTOR_REQUIRED','A verified admin actor is required.');
            return withPlaceContentTransaction(pool,types,tx=>patchPlaceContentInTransaction(tx,types,id,key,body,actor));
        }
    };
}
