import type sql from 'mssql';
import {permitsPortalDatabase,portalDatabaseIdentityQuery,SCHEMA_REHEARSAL_DATABASE} from '../portalV3/databasePolicy';
import {ReleaseError,assertSnapshotCoherent,hashJson,verifyRelease,type Release,type Snapshot} from './manifest';
import {applyPlaceContentOverrides,readPlaceContentOverrides,attachPlaceProfileSnapshot} from './placeContentSnapshot';
type Context = sql.ConnectionPool | sql.Transaction;

export async function assertReleaseStaging(context: Context) {
    const row=(await context.request().query(portalDatabaseIdentityQuery())).recordset[0];
    if(row?.db===SCHEMA_REHEARSAL_DATABASE && process.env.PORTAL_SCHEMA_REHEARSAL_TEST==='1' && await permitsPortalDatabase(context,row)) return;
    if(row?.db!=='MappedIn3DModels_STG'||row.id===row.sourceId)
        throw new ReleaseError(503,'STAGING_ONLY','WP05 requires the independent staging database.');
}
export async function assertPortalReleaseDatabase(context: Context) {
    const row=(await context.request().query(portalDatabaseIdentityQuery())).recordset[0];
    if(!(await permitsPortalDatabase(context,row)))
        throw new ReleaseError(503,'STAGING_ONLY','An authorized independent portal database is required.');
}
export async function stagingTransaction<T>(pool:sql.ConnectionPool,types:typeof import('mssql'),enabled:boolean,
    work:(tx:sql.Transaction)=>Promise<T>,lockSite=false,
    assertDatabase:(context:Context)=>Promise<void>=assertPortalReleaseDatabase):Promise<T> {
    if(!enabled) throw new ReleaseError(503,'WP05_DISABLED','WP05 staging control plane is disabled.');
    const tx=pool.transaction();
    await tx.begin(types.ISOLATION_LEVEL.SERIALIZABLE);
    try {
        await assertDatabase(tx);
        {
            // Acquire the same lock before either reader or writer touches release
            // tables. Shared readers avoid inverse assignment/history lock order.
            const result=await tx.request().query(`DECLARE @lock int;
                EXEC @lock=sys.sp_getapplock @Resource=N'WP05:site:default',@LockMode=N'${lockSite?'Exclusive':'Shared'}',
                    @LockOwner=N'Transaction',@LockTimeout=15000;
                SELECT @lock AS lockStatus;`);
            if(result.recordset[0].lockStatus<0) throw new ReleaseError(409,'RELEASE_BUSY','Another release operation is in progress. Retry the same request.');
        }
        const result=await work(tx);
        await tx.commit();
        return result;
    } catch(error) {await tx.rollback().catch(()=>{});throw error;}
}
// Explicit allowlist: text/locales/identity/taxonomy only. External image/icon/model bytes
// and runtime provider configuration are excluded, not marked ready without validation.
const sections = {
    source:"SELECT SourceArtifactId,SourceKey,SourceKind,IsPublished FROM dbo.MapSources WHERE SourceKey=N'legacy-import:v1'",
    places:`SELECT p.PlaceId,p.LegacyAreaListID,p.IdentityKind,p.Lifecycle,
        a.MappedinID,a.Name,a.VN,a.EN,a.ZH,a.JA,a.KO,a.FloorID
        FROM dbo.PlaceRegistry p JOIN dbo.AreaList a ON a.AreaListID=p.LegacyAreaListID`,
    information:`SELECT InformationID,AreaListID,InformationVI,InformationEN,InformationZH,InformationJA,InformationKO,
        Phone,OpeningHours,LocationDetail_VN,LocationDetail_EN,LocationDetail_ZH,LocationDetail_JA,LocationDetail_KO FROM dbo.AreaInformation`,
    categories:'SELECT CategoryID,CategoryName,EN,ZH,JA,KO,DisplayOrder FROM dbo.Categories',
    subcategories:'SELECT SubCategoryID,CategoryID,SubCategoryName,EN,ZH,JA,KO,DisplayOrder FROM dbo.SubCategories',
    assignments:'SELECT AssignmentID,AreaListID,SubCategoryID FROM dbo.AreaCategory',
    floorRegistry:'SELECT FloorId,LegacyFloorKey,Lifecycle FROM dbo.FloorRegistry',
    floorTranslations:'SELECT FloorId,MappedinId,FloorCode,SortOrder,VN,EN,ZH,JA,KO FROM dbo.Translation_Floors',
    geometry:`SELECT g.BindingVersionId,g.SourceArtifactId,g.PlaceId,g.FloorId,g.SourceAreaListID,g.SourceMappedinID,
        g.VersionNo,g.IsCurrent,g.ReleaseState FROM dbo.GeometryBindingVersions g
        JOIN dbo.MapSources s ON s.SourceArtifactId=g.SourceArtifactId WHERE s.SourceKey=N'legacy-import:v1' AND g.IsCurrent=1`,
    floorBindings:`SELECT b.BindingVersionId,b.SourceArtifactId,b.FloorId,b.SourceFloorKey,b.VersionNo,b.ReleaseState
        FROM dbo.FloorBindingVersions b JOIN dbo.MapSources s ON s.SourceArtifactId=b.SourceArtifactId
        WHERE s.SourceKey=N'legacy-import:v1' AND b.ReleaseState=N'published'`,
    occupancy:`SELECT o.OccupancyId,o.ServicePlaceId,o.PhysicalPlaceId,o.SourceArtifactId,o.VersionNo,o.IsCurrent
        FROM dbo.OccupancyBindings o JOIN dbo.MapSources s ON s.SourceArtifactId=o.SourceArtifactId
        WHERE s.SourceKey=N'legacy-import:v1' AND o.IsCurrent=1`,
    operations:'SELECT RestrictionId,PhysicalPlaceId,RestrictionType,Reason,IsActive FROM dbo.PhysicalRestrictions WHERE IsActive=1'
};
export async function captureSnapshot(tx:sql.Transaction):Promise<Snapshot> {
    const data:Record<string,any[]>={};
    for(const [key,query] of Object.entries(sections)) {
        const result=await tx.request().query(`SELECT (${query} FOR JSON PATH, INCLUDE_NULL_VALUES) AS rowsJson`);
        data[key]=(JSON.parse(result.recordset[0].rowsJson??'[]')??[])
            .sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b),'en'));
    }
    const total=(await tx.request().query('SELECT COUNT(*) AS total FROM dbo.AreaList')).recordset[0].total;
    if(total!==data.places.length) throw new ReleaseError(409,'INCOHERENT_SOURCE','Some authoritative places lack stable identity bindings. No migration was performed.');
    const snapshot={source:data.source,places:data.places,information:data.information,
        taxonomy:{categories:data.categories,subcategories:data.subcategories,assignments:data.assignments},
        floors:{registry:data.floorRegistry,translations:data.floorTranslations},
        bindings:{geometry:data.geometry,floors:data.floorBindings,occupancy:data.occupancy},
        aliases:[],operations:data.operations,providerGenerations:[]};
    assertSnapshotCoherent(snapshot);
    return snapshot;
}
// Candidate capture only. Raw captureSnapshot remains the live source/safety
// authority input for historical reads, publication checks and content rollback.
export async function captureReleaseSnapshot(tx:sql.Transaction,types?:typeof import('mssql')):Promise<Snapshot> {
    const raw=await captureSnapshot(tx);
    const heads=await readPlaceContentOverrides(tx);
    return attachPlaceProfileSnapshot(tx,types,applyPlaceContentOverrides(raw,heads),heads);
}
export async function insertRelease(tx:sql.Transaction,types:typeof import('mssql'),row:Release) {
    await tx.request().input('id',types.UniqueIdentifier,row.releaseId).input('site',types.NVarChar(50),row.siteId)
        .input('label',types.NVarChar(200),row.label).input('createdAt',types.DateTime2,new Date(row.createdAt))
        .input('actor',types.NVarChar(200),row.createdBy).input('restored',types.UniqueIdentifier,row.restoredFromReleaseId)
        .input('manifest',types.NVarChar(types.MAX),JSON.stringify(row.manifest)).input('hash',types.Char(64),row.manifestSha256)
        .input('snapshot',types.NVarChar(types.MAX),JSON.stringify(row.snapshot))
        .query(`INSERT dbo.MapReleases(ReleaseId,SiteId,Label,CreatedAt,CreatedBy,RestoredFromReleaseId,ManifestJson,ManifestSha256,SnapshotJson)
            VALUES(@id,@site,@label,@createdAt,@actor,@restored,@manifest,@hash,@snapshot)`);
}
export function decodeRelease(row:any):Release {
    const manifest=JSON.parse(row.ManifestJson);
    return verifyRelease({releaseId:row.ReleaseId.toLowerCase(),siteId:row.SiteId,label:row.Label,
        createdAt:manifest.createdAt,createdBy:row.CreatedBy,restoredFromReleaseId:row.RestoredFromReleaseId?.toLowerCase()??null,
        manifest,manifestSha256:row.ManifestSha256,snapshot:JSON.parse(row.SnapshotJson)} as Release);
}
export async function loadRelease(tx:sql.Transaction,types:typeof import('mssql'),releaseId:string) {
    const row=(await tx.request().input('id',types.UniqueIdentifier,releaseId)
        .query("SELECT * FROM dbo.MapReleases WHERE ReleaseId=@id AND SiteId=N'default'")).recordset[0];
    if(!row) throw new ReleaseError(404,'RELEASE_NOT_FOUND','Release not found for the requested site.');
    return decodeRelease(row);
}

// The caller holds the exclusive staging site lock for the request and its effect.
export async function runReleaseRequest<T>(tx:sql.Transaction,types:typeof import('mssql'),key:string,
    request:unknown,work:()=>Promise<T>,beforeCommit?:(tx:sql.Transaction)=>Promise<void>):Promise<T> {
    const digest=hashJson(request);
    const previous=(await tx.request().input('key',types.UniqueIdentifier,key).query(
        "SELECT RequestSha256,ResponseJson FROM dbo.MapReleaseRequests WHERE SiteId=N'default' AND IdempotencyKey=@key")).recordset[0];
    if(previous) {
        if(previous.RequestSha256!==digest) throw new ReleaseError(409,'IDEMPOTENCY_CONFLICT','This idempotency key belongs to another request.');
        return JSON.parse(previous.ResponseJson);
    }
    const response=await work();
    await tx.request().input('key',types.UniqueIdentifier,key).input('hash',types.Char(64),digest)
        .input('response',types.NVarChar(types.MAX),JSON.stringify(response)).query(
            "INSERT dbo.MapReleaseRequests(SiteId,IdempotencyKey,RequestSha256,ResponseJson) VALUES(N'default',@key,@hash,@response)");
    await beforeCommit?.(tx);
    return response;
}
export async function assignment(tx:sql.Transaction,types:typeof import('mssql'),channel:string) {
    const row=(await tx.request().input('channel',types.NVarChar(50),channel).query(
        "SELECT ActiveReleaseId,Revision FROM dbo.MapReleaseChannels WHERE SiteId=N'default' AND ChannelId=@channel")).recordset[0];
    return {activeReleaseId:row?.ActiveReleaseId?.toLowerCase()??null,revision:row?.Revision??0};
}
