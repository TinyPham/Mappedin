import {randomUUID} from 'node:crypto';
import type sql from 'mssql';
import type {PortalWriteAuthorizer} from '../auth/portalPermissions';
import {assertPortalReleaseDatabase,decodeRelease,stagingTransaction} from '../releases/manifestRepository';
import {getAssetPreview} from '../assets/assetLibraryRepository';
import {bindAssetObjectStore} from '../assets/assetObjectContent';
import type {AssetObjectStore} from '../assets/persistentAssetStore';
import {type Channel,type LegacyPlace,type Localized,type Place,type Profile,type Revision,type Settings,
    PortalError,buildPlaces,channels,conflict,defaultSettings,invalid,missing,snapshotDigest,uuid} from './model';
import {validateGallery} from './gallery';
import {validateOpeningSchedule} from './openingHours';
import {validatePartner,validateCampaign} from './commerce';
import type {Service} from './services';
import {parsePlaceImport} from './placeImport';
import {decideAvailabilityEvent,projectAvailability,type AvailabilityEvent} from './availability';
import type {ProviderProfile} from './providerRegistry';
import {createBookingIntent,handoffBookingIntent,cancelBookingIntent,expireBookingIntent,type BookingIntent,type BookingScope} from './booking';
import {createProposal,transitionProposal,type PartnerPrincipal,type Proposal} from './governance';
import {readStoreRights} from '../auth/storeAccess';
import {assertStoreTargets,campaignTargets,nextStoreCampaign,projectStoreCampaigns,type CampaignAction,type ReviewAction,
    type StoreRights} from './storeCampaignPolicy';
import {createStoreCampaignSql,type StoreCampaignEntry} from './storeCampaignSql';

type Sql=typeof import('mssql');
type RepositoryOptions={pool:sql.ConnectionPool;sql:Sql;site:string;assetObjectStore?:AssetObjectStore;storeWorkspace?:boolean;
    assertDatabase?:(context:sql.ConnectionPool|sql.Transaction)=>Promise<void>};
export type StoreActor={id:number;username:string;tokenVersion:number};
export type EntityType='place'|'partner'|'campaign'|'settings'|'service';
type Partner=ReturnType<typeof validatePartner>;
type Campaign=ReturnType<typeof validateCampaign>;
type Ref={assetId:string;revision:number};
type ReleaseTarget={id:string;digest:string};
type BulkReleaseAction='approve'|'publish';
type ReleaseAction=BulkReleaseAction|'schedule';
export type Snapshot={version:1;settings:Settings;places:Place[];partners:Revision<Partner>[];
    campaigns:Revision<Campaign>[];assets:Ref[];aliases:Record<string,string>;services?:Revision<Service>[]};
type Head={releaseId:string|null;revision:number};
const emptyHead:Head={releaseId:null,revision:0};
const settingsKey='00000000-0000-4000-8000-000000000011';
type ChannelSettings=Pick<Settings,'galleryIntervalSeconds'|'commercial'>;
type SiteSettings={registry:Omit<Settings,keyof ChannelSettings>;channels:Partial<Record<Channel,ChannelSettings>>};
type SettingsTarget=Channel|'all';
function settingsDocument(value:Settings,previous?:SiteSettings,targets:readonly Channel[]=[]):SiteSettings {
    const {galleryIntervalSeconds,commercial,...registry}=value;
    const next={...previous?.channels};
    for(const target of targets) next[target]={galleryIntervalSeconds,commercial};
    return {registry,channels:next};
}
const emptySettings=settingsDocument(defaultSettings);
function readSettings(row?:DraftRow):SiteSettings {
    return row?decodeDraft<SiteSettings>(row).value:emptySettings;
}
function channelSettings(value:SiteSettings,target:Channel):Settings {
    return {...defaultSettings,...value.registry,...value.channels[target]};
}
function settingsView(document:SiteSettings,target:SettingsTarget) {
    if(target!=='all') return {value:channelSettings(document,target)};
    const value=channelSettings(document,'web');
    const channelValues=channels.map(channel=>{
        const {galleryIntervalSeconds,commercial}=channelSettings(document,channel);
        return {channel,galleryIntervalSeconds,commercial};
    });
    const mixed=channelValues.some(row=>row.galleryIntervalSeconds!==value.galleryIntervalSeconds||row.commercial!==value.commercial);
    return {value,channelValues,mixed};
}
type DraftRow={EntityType:EntityType;EntityId:string;Revision:number;ContentJson:string;UpdatedAt:Date;UpdatedBy:string};
type ReleaseRow={ReleaseId:string;ChannelId:Channel;ExpectedHead:number;State:string;ContentHash:string;
    SnapshotJson:string;Label:string;CreatedBy:string;ReviewedBy:string|null;CreatedAt:Date;RunAt:Date|null;RestoredFrom:string|null};
const releaseColumns='ReleaseId,ChannelId,ExpectedHead,State,ContentHash,Label,CreatedBy,ReviewedBy,CreatedAt,RunAt,RestoredFrom';
function mergeProfile(saved:Profile,patch:Profile):Profile {
    return {...saved,...patch,...(patch.names?{names:{...saved.names,...patch.names}}:{}),
        ...(patch.descriptions?{descriptions:{...saved.descriptions,...patch.descriptions}}:{})};
}
const decodeDraft=<T>(row:DraftRow):Revision<T>=>({id:row.EntityId.toLowerCase(),revision:row.Revision,value:JSON.parse(row.ContentJson)});
const releaseView=(row:ReleaseRow)=>({id:row.ReleaseId.toLowerCase(),channel:row.ChannelId,expectedRevision:row.ExpectedHead,
    state:row.State,digest:row.ContentHash,label:row.Label,createdBy:row.CreatedBy,reviewedBy:row.ReviewedBy,
    createdAt:row.CreatedAt.toISOString(),runAt:row.RunAt?.toISOString()??null,restoredFrom:row.RestoredFrom?.toLowerCase()??null});

export async function assertPortalV3Schema(pool:sql.ConnectionPool|sql.Transaction) {
    const [row]=(await pool.request().query(`SELECT COUNT(*) AS n,
        COL_LENGTH(N'dbo.UsageMetrics',N'EntityId') AS entityBytes,COL_LENGTH(N'dbo.UsageMetrics',N'ReleaseId') AS releaseBytes
        FROM sys.tables WHERE schema_id=SCHEMA_ID(N'dbo') AND
        name IN(N'ContentDrafts',N'ContentReleases',N'ActiveReleases',N'AuditLogs',N'CampaignSuppressions',N'ContentReleaseAssets',
            N'UsageMetrics',N'AvailabilityEvents',N'ServiceAvailability',N'ContentProposals',N'Providers',N'BookingRequests',
            N'BookingEvents',N'ProviderSyncJobs',N'ProviderEventReceipts',N'ProviderSyncRuns',N'ServiceTemplates')`)).recordset;
    if(row?.n!==17||row.entityBytes!==16||row.releaseBytes!==16)
        throw new PortalError(503,'V3_SCHEMA_REQUIRED','Áp dụng migration Portal V3 trên staging bằng scripts/applyPortalV3Staging.mjs.');
}

function languages(row:any,prefix=''):Localized {
    const names=prefix?{vi:'InformationVI',en:'InformationEN',zh:'InformationZH',ja:'InformationJA',ko:'InformationKO'}:
        {vi:'VN',en:'EN',zh:'ZH',ja:'JA',ko:'KO'};
    return Object.fromEntries(Object.entries(names).filter(([,field])=>row[field]!==undefined).map(([locale,field])=>[locale,row[field]]));
}
function safeLegacyImage(value:unknown):string|null {
    if(typeof value!=='string'||!value.trim()) return null;
    const image=value.trim();
    if(/^\/uploads\/[\w./%-]+$/i.test(image)&&!image.split('/').includes('..')) return image;
    try {const parsed=new URL(image);return ['http:','https:'].includes(parsed.protocol)&&!parsed.username&&!parsed.password?parsed.href:null;}
    catch {return null;}
}
function snapshotFrom(row:ReleaseRow):Snapshot {
    const envelope={channel:row.ChannelId,expectedRevision:row.ExpectedHead,restoredFrom:row.RestoredFrom?.toLowerCase()??null,
        snapshot:JSON.parse(row.SnapshotJson) as Snapshot};
    if(envelope.snapshot.version!==1||snapshotDigest(envelope)!==row.ContentHash)
        throw new PortalError(503,'RELEASE_INTEGRITY','Không xác minh được bản phát hành.');
    return envelope.snapshot;
}

export function createPortalV3Repository({pool,sql:types,site,assetObjectStore,storeWorkspace=false,assertDatabase}:RepositoryOptions) {
    const scoped=(context:sql.Transaction|sql.ConnectionPool)=>context.request().input('site',types.NVarChar(50),site);
    const rev=(tx:sql.Transaction,kind:EntityType,key:string)=>scoped(tx).input('kind',types.VarChar(12),kind).input('id',types.UniqueIdentifier,key);
    const byChannel=(context:sql.Transaction|sql.ConnectionPool,target:Channel)=>scoped(context).input('channel',types.VarChar(12),target);
    const byRelease=(context:sql.Transaction|sql.ConnectionPool,key:string)=>scoped(context).input('id',types.UniqueIdentifier,key);
    const transaction=<T>(work:(tx:sql.Transaction)=>Promise<T>,write=false)=>stagingTransaction(pool,types,true,async tx=>{
        bindAssetObjectStore(tx,assetObjectStore);
        return work(tx);
    },write,assertDatabase);
    const storeCampaigns=createStoreCampaignSql(types,site);
    async function basePlaces(tx:sql.Transaction):Promise<{places:LegacyPlace[];aliases:Record<string,string>}> {
        const {recordset}=await tx.request().query(`
            SELECT p.PlaceId,a.AreaListID,a.Name,a.VN,a.EN,a.ZH,a.JA,a.KO,
                NULLIF(LTRIM(RTRIM(a.MappedinID)),N'') AS MappedinID,g.SourceMappedinID,g.FloorId,
                NULLIF(LTRIM(RTRIM(COALESCE(floorRegistry.LegacyFloorKey,a.FloorID))),N'') AS MapFloorId,
                i.InformationVI,i.InformationEN,i.InformationZH,i.InformationJA,i.InformationKO,i.Phone,i.OpeningHours,
                COALESCE(NULLIF(i.UIImageUrl,N''),NULLIF(i.MappedinImageUrl,N''),NULLIF(i.RunUrl,N'')) AS ImageUrl,
                f.FloorLabel,c.CategoryID,c.SubCategoryID,gate.GateNo
            FROM dbo.PlaceRegistry p JOIN dbo.AreaList a ON a.AreaListID=p.LegacyAreaListID
            OUTER APPLY (SELECT TOP(1) g.FloorId,g.SourceMappedinID FROM dbo.GeometryBindingVersions g
                JOIN dbo.MapSources s ON s.SourceArtifactId=g.SourceArtifactId
                WHERE g.PlaceId=p.PlaceId AND g.IsCurrent=1 AND g.ReleaseState=N'published' AND s.IsPublished=1
                  AND s.SourceKey=N'legacy-import:v1' ORDER BY g.VersionNo DESC) g
            OUTER APPLY (SELECT TOP(1) COALESCE(t.VN,t.FloorCode,t.MappedinId) AS FloorLabel
                FROM dbo.Translation_Floors t WHERE t.MappedinId=a.FloorID ORDER BY t.SortOrder,t.FloorId) f
            OUTER APPLY (SELECT TOP(1) ac.SubCategoryID,sc.CategoryID FROM dbo.AreaCategory ac
                JOIN dbo.SubCategories sc ON sc.SubCategoryID=ac.SubCategoryID WHERE ac.AreaListID=a.AreaListID ORDER BY ac.AssignmentID) c
            OUTER APPLY (SELECT TOP(1) gf.GateNo FROM dbo.FlightGateNavigationMap gf
                WHERE gf.MappedinID=g.SourceMappedinID ORDER BY gf.GateNo) gate
            LEFT JOIN dbo.FloorRegistry floorRegistry ON floorRegistry.FloorId=g.FloorId
            LEFT JOIN dbo.AreaInformation i ON i.AreaListID=a.AreaListID
                AND (SELECT COUNT(*) FROM dbo.AreaInformation info WHERE info.AreaListID=a.AreaListID)=1
            WHERE p.Lifecycle=N'published' ORDER BY a.AreaListID;`);
        const places:LegacyPlace[]=recordset.map(row=>({id:row.PlaceId.toLowerCase(),legacyAreaId:row.AreaListID,
            name:row.VN?.trim()||row.Name?.trim()||row.EN?.trim()||'Địa điểm chưa có tên',mappedinId:row.SourceMappedinID?.trim()||row.MappedinID,
            geometryAvailable:Boolean(row.SourceMappedinID?.trim()),floorId:row.FloorId?.toLowerCase()??null,floorLabel:row.FloorLabel,
            mapFloorId:row.MapFloorId??null,
            names:{...languages(row),vi:row.VN?.trim()||row.Name?.trim()||row.EN?.trim()||'Địa điểm chưa có tên'},descriptions:languages(row,'information'),
            phone:row.Phone,legacyHours:row.OpeningHours,legacyImage:safeLegacyImage(row.ImageUrl),
            categoryId:row.CategoryID,subCategoryId:row.SubCategoryID,operational:row.GateNo!=null,
            codes:row.GateNo==null?[]:[`Gate ${row.GateNo}`,`Cửa ${row.GateNo}`]}));
        const aliases:Record<string,string>={};
        const [approved]=(await tx.request().query(`SELECT r.* FROM dbo.MapReleaseChannels a
            JOIN dbo.MapReleases r ON r.ReleaseId=a.ActiveReleaseId
            WHERE a.SiteId=N'default' AND a.ChannelId=N'staging'`)).recordset;
        if(approved) {
            const release=decodeRelease(approved).snapshot;
            const names=new Map(release.places.map(row=>[String(row.PlaceId).toLowerCase(),row]));
            const info=new Map<number,any>();
            const duplicates=new Set<number>();
            for(const row of release.information) {
                if(info.has(row.AreaListID)) duplicates.add(row.AreaListID);
                info.set(row.AreaListID,row);
            }
            for(const place of places) {
                const name=names.get(place.id), content=info.get(place.legacyAreaId);
                if(name&&name.LegacyAreaListID===place.legacyAreaId) place.names={...place.names,...languages(name),
                    vi:name.VN?.trim()||name.Name?.trim()||place.name};
                if(content&&place.legacyAreaId!==null&&!duplicates.has(place.legacyAreaId)) {
                    place.descriptions=languages(content,'information');place.phone=content.Phone;place.legacyHours=content.OpeningHours;
                }
            }
            for(const alias of release.aliases as Record<string,unknown>[]) {
                const from=alias.FromPlaceId??alias.fromPlaceId, to=alias.ToPlaceId??alias.toPlaceId;
                if(typeof from==='string'&&typeof to==='string'&&uuid.test(from)&&uuid.test(to)) aliases[from.toLowerCase()]=to.toLowerCase();
            }
        }
        return {places,aliases};
    }
    async function drafts(tx:sql.Transaction,kind?:EntityType) {
        return (await scoped(tx).input('kind',types.VarChar(12),kind??null).query<DraftRow>(`SELECT EntityType,EntityId,Revision,ContentJson,UpdatedAt,UpdatedBy
            FROM dbo.ContentDrafts WHERE SiteId=@site AND (@kind IS NULL OR EntityType=@kind) ORDER BY EntityType,EntityId;`)).recordset;
    }
    async function draft(tx:sql.Transaction,kind:EntityType,key:string) {
        return (await rev(tx,kind,key).query<DraftRow>(`SELECT EntityType,EntityId,Revision,ContentJson,UpdatedAt,UpdatedBy
            FROM dbo.ContentDrafts WHERE SiteId=@site AND EntityType=@kind AND EntityId=@id;`)).recordset[0];
    }
    function representedPartner(actor:string,partnerId:string,partner:Partner|null):PartnerPrincipal {
        return {id:actor,role:'partner-editor',status:partner?.active?'active':'revoked',
            grants:partner?.active?[{siteId:site,partnerId,placeIds:partner.placeIds,assetIds:[]}]:[]};
    }
    async function saveDraft<V>(tx:sql.Transaction,kind:EntityType,entity:string,revision:number,value:V,actor:string,previous?:DraftRow) {
        await rev(tx,kind,entity).input('revision',types.Int,revision).input('json',types.NVarChar(types.MAX),JSON.stringify(value))
            .input('actor',types.NVarChar(200),actor).query(`
            IF @revision=1 INSERT dbo.ContentDrafts(SiteId,EntityType,EntityId,Revision,ContentJson,UpdatedBy) VALUES(@site,@kind,@id,@revision,@json,@actor);
            ELSE UPDATE dbo.ContentDrafts SET Revision=@revision,ContentJson=@json,UpdatedBy=@actor,UpdatedAt=SYSUTCDATETIME()
                WHERE SiteId=@site AND EntityType=@kind AND EntityId=@id;`);
        await audit(tx,kind,entity,'save',actor,revision,previous?JSON.parse(previous.ContentJson):null,value);
        return {id:entity,revision,value};
    }
    async function audit(tx:sql.Transaction,kind:string,key:string,action:string,actor:string,revision:number|null,before:unknown,after:unknown) {
        await scoped(tx).input('kind',types.VarChar(16),kind).input('id',types.UniqueIdentifier,key)
            .input('action',types.VarChar(20),action).input('actor',types.NVarChar(200),actor).input('revision',types.Int,revision)
            .input('before',types.NVarChar(types.MAX),before==null?null:JSON.stringify(before))
            .input('after',types.NVarChar(types.MAX),after==null?null:JSON.stringify(after)).query(`
            INSERT dbo.AuditLogs(SiteId,EntityType,EntityId,Action,Revision,Actor,BeforeJson,AfterJson)
            VALUES(@site,@kind,@id,@action,@revision,@actor,@before,@after);`);
    }
    async function head(context:sql.Transaction|sql.ConnectionPool,target:Channel):Promise<Head> {
        const [row]=(await byChannel(context,target).query<{ReleaseId:string;Revision:number}>(`SELECT ReleaseId,Revision
            FROM dbo.ActiveReleases WHERE SiteId=@site AND ChannelId=@channel;`)).recordset;
        return row?{releaseId:row.ReleaseId.toLowerCase(),revision:row.Revision}:emptyHead;
    }
    async function exactRelease(tx:sql.Transaction,key:string) {
        const [row]=(await byRelease(tx,key).query<ReleaseRow>(`SELECT ${releaseColumns},SnapshotJson
            FROM dbo.ContentReleases WHERE SiteId=@site AND ReleaseId=@id;`)).recordset;
        if(!row) return missing('Không tìm thấy bản phát hành.');
        return row;
    }
    async function approveAsset(tx:sql.Transaction,ref:Ref,verifyBytes=true) {
        const [row]=(await tx.request().input('asset',types.UniqueIdentifier,ref.assetId).input('revision',types.Int,ref.revision)
            .query(`SELECT Decision FROM dbo.ImageReviews WHERE AssetId=@asset AND Revision=@revision;`)).recordset;
        if(row?.Decision!=='approve') conflict('ASSET_NOT_APPROVED','Cần duyệt từng phiên bản ảnh được sử dụng.');
        if(verifyBytes) return getAssetPreview(tx,types,ref.assetId,ref.revision);
    }
    function settingsFrom(rows:DraftRow[],target:Channel) {
        const selected=rows.find(row=>row.EntityType==='settings'&&row.EntityId.toLowerCase()===settingsKey);
        return channelSettings(readSettings(selected),target);
    }
    async function snapshot(tx:sql.Transaction,target:Channel):Promise<Snapshot> {
        const [source,rows]=[await basePlaces(tx),await drafts(tx)];
        const settings=settingsFrom(rows,target);
        const places=buildPlaces(source.places,rows.filter(row=>row.EntityType==='place').map(decodeDraft<Profile>));
        const partners=rows.filter(row=>row.EntityType==='partner').map(decodeDraft<Partner>);
        const campaigns=rows.filter(row=>row.EntityType==='campaign').map(decodeDraft<Campaign>);
        const services=rows.filter(row=>row.EntityType==='service').map(decodeDraft<Service>);
        const eligible=new Map(places.filter(place=>place.active).map(place=>[place.id,place]));
        for(const place of eligible.values()) {
            if(!settings.types.some(type=>type.key===place.type)) conflict('UNKNOWN_PLACE_TYPE','Một hồ sơ dùng loại chưa bật trên kênh này.');
            if(!Object.values(place.names).some(Boolean)) conflict('PLACE_NAME_REQUIRED','Hồ sơ đang hoạt động cần ít nhất một tên.');
            if(place.revision>0) validatePlaceExtras(place,settings);
        }
        for(const partner of partners) if(partner.value.active&&partner.value.placeIds.some(key=>!eligible.has(key)))
            conflict('INVALID_PARTNER_PLACE','Đối tác đang liên kết địa điểm đã ngừng hoặc không tồn tại.');
        for(const service of services) if(service.value.active&&service.value.channels.includes(target)&&service.value.placeIds.some(key=>!eligible.has(key)))
            conflict('INVALID_SERVICE_PLACE','Dịch vụ đang liên kết địa điểm đã ngừng hoặc không tồn tại.');
        for(const promo of campaigns) if(promo.value.enabled&&promo.value.channels.includes(target)) {
            if(promo.value.placeIds.some(key=>!eligible.has(key)||eligible.get(key)?.operational))
                conflict('INVALID_CAMPAIGN_PLACE','Chiến dịch chỉ gắn địa điểm đang hoạt động và không thuộc điều hướng khai thác.');
        }
        const representatives=campaigns.filter(x=>x.value.enabled&&x.value.channels.includes(target));
        const refs=[...places.filter(x=>x.active).flatMap(x=>validateGallery(x.gallery??[])),
            ...representatives.flatMap(x=>x.value.asset?[x.value.asset]:[])];
        const assets=[...new Map(refs.map(x=>[`${x.assetId}:${x.revision}`,{assetId:x.assetId,revision:x.revision}])).values()];
        return {version:1,settings,places,partners,campaigns,assets,aliases:source.aliases,services};
    }
    async function persistPins(tx:sql.Transaction,key:string,assets:Ref[]) {
        for(const ref of assets) await approveAsset(tx,ref);
        if(!assets.length) return;
        await byRelease(tx,key).input('assets',types.NVarChar(types.MAX),JSON.stringify(assets)).query(`
            INSERT dbo.ContentReleaseAssets(SiteId,ReleaseId,AssetId,AssetRevision)
            SELECT @site,@id,assetId,revision FROM OPENJSON(@assets) WITH(assetId uniqueidentifier,revision int);`);
    }
    async function prepareRelease(tx:sql.Transaction,target:Channel,label:string,expectedRevision:number,actor:string,restoreId:string|null) {
        const current=await head(tx,target);
        if(current.revision!==expectedRevision) conflict('RELEASE_CHANGED','Kênh đã đổi. Tải lại trước khi tạo bản phát hành.');
        let content:Snapshot;
        if(restoreId) {
            const source=await exactRelease(tx,restoreId);
            if(source.ChannelId!==target||source.State!=='published') invalid('Chọn bản đã phát hành của kênh này để khôi phục.');
            content=snapshotFrom(source);
        } else content=await snapshot(tx,target);
        const digest=snapshotDigest({channel:target,expectedRevision,restoredFrom:restoreId,snapshot:content});
        const key=randomUUID();
        await byChannel(tx,target).input('id',types.UniqueIdentifier,key).input('expected',types.Int,expectedRevision)
            .input('label',types.NVarChar(200),label).input('hash',types.Char(64),digest).input('actor',types.NVarChar(200),actor)
            .input('json',types.NVarChar(types.MAX),JSON.stringify(content)).input('restore',types.UniqueIdentifier,restoreId).query(`
            INSERT dbo.ContentReleases(SiteId,ReleaseId,ChannelId,ExpectedHead,Label,State,ContentHash,SnapshotJson,CreatedBy,RestoredFrom)
            VALUES(@site,@id,@channel,@expected,@label,'candidate',@hash,@json,@actor,@restore);`);
        await persistPins(tx,key,content.assets);
        await audit(tx,'release',key,restoreId?'prepare-rollback':'prepare',actor,expectedRevision,null,{digest,channel:target});
        return releaseView(await exactRelease(tx,key));
    }
    function checkedSnapshot(row:ReleaseRow,digest:string) {
        if(row.ContentHash!==digest) conflict('HASH_CHANGED','Mã bản phát hành không khớp.');
        return snapshotFrom(row);
    }
    async function verifyPins(tx:sql.Transaction,key:string,assets:Ref[]) {
        const {recordset}=await byRelease(tx,key).query<{AssetId:string;AssetRevision:number}>(`SELECT AssetId,AssetRevision
            FROM dbo.ContentReleaseAssets WHERE SiteId=@site AND ReleaseId=@id;`);
        const pins=new Set(recordset.map(row=>`${row.AssetId.toLowerCase()}:${row.AssetRevision}`));
        if(pins.size!==assets.length||assets.some(asset=>!pins.has(`${asset.assetId.toLowerCase()}:${asset.revision}`)))
            throw new PortalError(503,'RELEASE_INTEGRITY','Không xác minh được ảnh của bản phát hành.');
    }
    async function applyReleaseAction(tx:sql.Transaction,row:ReleaseRow,action:ReleaseAction,digest:string,actor:string,runAt?:Date) {
        const key=row.ReleaseId;
        if(action==='publish'&&row.State==='published') return activate(tx,row,actor);
        const current=await head(tx,row.ChannelId);
        if(current.revision!==row.ExpectedHead) conflict('RELEASE_CHANGED','Kênh đã đổi. Tạo ứng viên mới.');
        if(action==='approve') {
            if(row.State==='approved'&&row.ReviewedBy===actor) return releaseView(row);
            if(row.State!=='candidate') conflict('INVALID_TRANSITION','Bản phát hành không còn chờ duyệt.');
            if(row.CreatedBy===actor) throw new PortalError(403,'REVIEWER_REQUIRED','Cần người duyệt khác người tạo bản phát hành.');
            await byRelease(tx,key).input('actor',types.NVarChar(200),actor).query(`UPDATE dbo.ContentReleases
                SET State='approved',ReviewedBy=@actor WHERE SiteId=@site AND ReleaseId=@id;`);
        } else {
            if(row.State!=='approved'||!row.ReviewedBy) conflict('APPROVAL_REQUIRED','Cần duyệt bản phát hành trước.');
            if(action==='publish') return activate(tx,row,actor);
            if(!runAt||runAt<=new Date()) invalid('Chọn thời gian phát hành trong tương lai.');
            await byRelease(tx,key).input('runAt',types.DateTime2,runAt).query(`UPDATE dbo.ContentReleases
                SET State='scheduled',RunAt=@runAt WHERE SiteId=@site AND ReleaseId=@id;`);
        }
        await audit(tx,'release',key,action,actor,row.ExpectedHead,{state:row.State},{digest,runAt:runAt?.toISOString()});
        return releaseView(await exactRelease(tx,key));
    }
    async function reviewerIsActive(tx:sql.Transaction,username:string|null) {
        if(!username) return false;
        const [row]=(await tx.request().input('reviewer',types.NVarChar(200),username).query(`
            SELECT Id FROM dbo.AdminUsers WHERE Username=@reviewer AND Role=N'admin' AND IsActive=1 AND MustChangePassword=0;`)).recordset;
        return Boolean(row);
    }
    async function activate(tx:sql.Transaction,row:ReleaseRow,actor:string) {
        const current=await head(tx,row.ChannelId);
        if(current.releaseId===row.ReleaseId.toLowerCase()&&row.State==='published') return current;
        if(current.revision!==row.ExpectedHead) conflict('RELEASE_CHANGED','Kênh đã đổi bản phát hành. Tạo ứng viên mới.');
        if(!await reviewerIsActive(tx,row.ReviewedBy)) conflict('APPROVAL_REVOKED','Tài khoản duyệt không còn quyền phát hành.');
        const content=snapshotFrom(row);
        for(const asset of content.assets) await approveAsset(tx,asset);
        const revision=current.revision+1;
        await byChannel(tx,row.ChannelId).input('id',types.UniqueIdentifier,row.ReleaseId).input('revision',types.Int,revision).query(`
            IF @revision=1 INSERT dbo.ActiveReleases(SiteId,ChannelId,Revision,ReleaseId) VALUES(@site,@channel,@revision,@id);
            ELSE UPDATE dbo.ActiveReleases SET Revision=@revision,ReleaseId=@id WHERE SiteId=@site AND ChannelId=@channel;
            UPDATE dbo.ContentReleases SET State='published' WHERE SiteId=@site AND ReleaseId=@id;`);
        await audit(tx,'release',row.ReleaseId,'publish',actor,revision,current,{releaseId:row.ReleaseId,channel:row.ChannelId});
        return {releaseId:row.ReleaseId.toLowerCase(),revision};
    }

    const storeActions=['place:edit','campaign:submit','campaign:publish'];
    const eligibleStore=(place:Place)=>place.active && !place.operational;
    const storeIds=(places:Place[])=>new Set(places.filter(eligibleStore).map(place=>place.id));
    function storeCampaignView(entry:StoreCampaignEntry) {
        const {id,revision,status,value,published}=entry;
        return {id,revision,status,value,publishedRevision:published?.revision??null,coveredPlaceIds:campaignTargets(entry)};
    }

    async function getStoreActor(tx:sql.Transaction,id:number,version?:number) {
        const [actor]=(await tx.request().input('id',types.Int,id).input('version',types.Int,version??null).query<{Role:string;Restricted:boolean}>(`
            SELECT Role,PlaceAccessRestricted AS Restricted FROM dbo.AdminUsers
            WHERE Id=@id AND IsActive=1 AND MustChangePassword=0 AND (@version IS NULL OR TokenVersion=@version);`)).recordset;
        if(!actor || (actor.Role!=='admin' && !(actor.Role==='operator' && actor.Restricted)))
            throw new PortalError(403,'STORE_SCOPE_REQUIRED','Cần tài khoản đang có quyền quản lý cửa hàng.');
        return actor;
    }

    async function getStorePlaces(tx:sql.Transaction) {
        return buildPlaces((await basePlaces(tx)).places,(await drafts(tx,'place')).map(decodeDraft<Profile>)).filter(place=>place.active);
    }

    async function getStoreScope(tx:sql.Transaction,actor:StoreActor) {
        if(!storeWorkspace) return missing('Quản lý cửa hàng chưa được bật.');
        const canReview=(await getStoreActor(tx,actor.id,actor.tokenVersion)).Role==='admin';
        const assigned:StoreRights=canReview ? new Map() : await readStoreRights(tx,types,actor.id);
        const places=await getStorePlaces(tx);
        const listed=places.filter(place=>canReview||assigned.has(place.id));
        const rights:StoreRights=new Map(listed.map(place=>[place.id,new Set([...(canReview?storeActions:assigned.get(place.id)!)].filter(
            action=>!place.operational||action==='place:edit'))]));
        return {canReview,rights,places:listed};
    }

    async function readPlaceProfile(tx:sql.Transaction,key:string) {
        const source=(await basePlaces(tx)).places;
        const previous=await draft(tx,'place',key);
        const built=buildPlaces(source,previous?[decodeDraft<Profile>(previous)]:[]).find(place=>place.id===key);
        if(!built) return missing('Không tìm thấy địa điểm.');
        return {place:built,draft:previous?decodeDraft<Profile>(previous).value:{},sourceHash:snapshotDigest(source.find(x=>x.id===key)??null)};
    }

    async function preparePlace(tx:sql.Transaction,entity:string,key:string|null,expected:number,value:Profile,sourceHash:string|undefined,previous?:DraftRow) {
        const source=(await basePlaces(tx)).places.find(row=>row.id===entity);
        if(key&&!previous&&!source) missing('Không tìm thấy địa điểm.');
        if(!key&&source) conflict('REVISION_CHANGED','Mã địa điểm mới đã tồn tại. Thử lưu lại.');
        if(source&&sourceHash!==snapshotDigest(source)) conflict('SOURCE_CHANGED','Dữ liệu nền đã đổi. Tải lại trước khi lưu.');
        const saved=previous?decodeDraft<Profile>(previous).value:{};
        const profile=mergeProfile(saved,value);
        const [place]=buildPlaces(source?[source]:[],[{id:entity,revision:expected+1,value:profile}]);
        if(place.active&&!Object.values(place.names).some(Boolean)) invalid('Nhập tên cho ít nhất một ngôn ngữ.');
        return profile;
    }

    async function verifyCampaignChannels(tx:sql.Transaction,value:Campaign) {
        if(!value.enabled) return;
        for(const target of value.channels) {
            const current=await head(tx,target);
            if(!current.releaseId) return conflict('STORE_CHANNEL_UNPUBLISHED','Kênh đã chọn chưa có bản phát hành bản đồ.');
            const source=await exactRelease(tx,current.releaseId);
            if(source.ChannelId!==target||source.State!=='published') return conflict('STORE_CHANNEL_UNPUBLISHED','Kênh đã chọn chưa có bản phát hành hợp lệ.');
            const content=snapshotFrom(source);
            if(!content.settings.commercial) return conflict('STORE_CHANNEL_NO_CAMPAIGNS','Kênh đã chọn đang tắt hiển thị ưu đãi.');
            const available=storeIds(content.places);
            if(!value.placeIds.every(key=>available.has(key)))
                conflict('STORE_NOT_PUBLISHED','Một cửa hàng chưa có mặt trên bản phát hành đang hoạt động của kênh đã chọn.');
        }
    }

    return {
        status:()=>assertPortalV3Schema(pool),
        async getPlaces() {return transaction(async tx=>{
            const source=await basePlaces(tx);
            return buildPlaces(source.places,(await drafts(tx,'place')).map(decodeDraft<Profile>));
        });},
        async getPlace(key:string) {return transaction(tx=>readPlaceProfile(tx,key));},
        async storeWorkspace(actor:StoreActor) {return transaction(async tx=>{
            const {canReview,places,rights}=await getStoreScope(tx,actor);
            const visible=(await storeCampaigns.list(tx)).filter(row=>canReview||campaignTargets(row).every(key=>rights.has(key)));
            return {canReview,places:places.map(place=>({id:place.id,name:place.names.vi||Object.values(place.names).find(Boolean)||place.id,
                actions:[...rights.get(place.id)!]})),campaigns:visible.map(storeCampaignView)};
        });},
        async storePlace(actor:StoreActor,key:string) {return transaction(async tx=>{
            const {rights}=await getStoreScope(tx,actor);
            assertStoreTargets(rights,[key]);
            return readPlaceProfile(tx,key);
        });},
        async storePlaceDraft(actor:StoreActor,key:string,expected:number,value:Profile,sourceHash?:string) {return transaction(async tx=>{
            const {rights}=await getStoreScope(tx,actor);
            assertStoreTargets(rights,[key],'place:edit');
            const previous=await draft(tx,'place',key);
            if((previous?.Revision??0)!==expected) conflict('REVISION_CHANGED','Bản nháp đã đổi. Tải lại trước khi lưu.');
            const profile=await preparePlace(tx,key,key,expected,value,sourceHash,previous);
            return saveDraft(tx,'place',key,expected+1,profile,actor.username,previous);
        },true);},
        async saveStoreCampaign(actor:StoreActor,key:string|null,expected:number,value:Campaign,action:CampaignAction) {return transaction(async tx=>{
            const {rights}=await getStoreScope(tx,actor);
            const previous=key?await storeCampaigns.get(tx,key):null;
            if(key&&!previous) return missing('Không tìm thấy ưu đãi.');
            if(previous) assertStoreTargets(rights,campaignTargets(previous),`campaign:${action}`);
            assertStoreTargets(rights,value.placeIds,`campaign:${action}`);
            if((previous?.revision??0)!==expected) conflict('REVISION_CHANGED','Ưu đãi đã đổi. Tải lại trước khi lưu.');
            if(action==='publish') await verifyCampaignChannels(tx,value);
            const next=nextStoreCampaign(previous,action,value);
            const saved=await storeCampaigns.save(tx,key??randomUUID(),previous,next,actor.id);
            await audit(tx,'store-campaign',saved.id,action,actor.username,saved.revision,previous,next);
            return storeCampaignView(saved);
        },true);},
        async reviewStoreCampaign(actor:StoreActor,key:string,expected:number,action:ReviewAction) {return transaction(async tx=>{
            if(!storeWorkspace) return missing('Quản lý cửa hàng chưa được bật.');
            if((await getStoreActor(tx,actor.id,actor.tokenVersion)).Role!=='admin')
                throw new PortalError(403,'STORE_REVIEW_REQUIRED','Cần quản trị viên duyệt ưu đãi.');
            const previous=await storeCampaigns.get(tx,key);
            if(!previous) return missing('Không tìm thấy ưu đãi.');
            if(previous.revision!==expected) conflict('REVISION_CHANGED','Ưu đãi đã đổi. Tải lại trước khi duyệt.');
            const next=nextStoreCampaign(previous,action);
            if(action==='approve') {
                if(previous.submittedBy===actor.id) throw new PortalError(403,'STORE_REVIEW_REQUIRED','Cần người duyệt khác người gửi.');
                const submitter=await getStoreActor(tx,previous.submittedBy);
                if(submitter.Role==='operator') assertStoreTargets(await readStoreRights(tx,types,previous.submittedBy),campaignTargets(previous),'campaign:submit');
                const available=storeIds(await getStorePlaces(tx));
                if(!previous.value.placeIds.every(id=>available.has(id))) return conflict('STORE_NOT_AVAILABLE','Một cửa hàng đã ngừng quản lý.');
                await verifyCampaignChannels(tx,previous.value);
            }
            const saved=await storeCampaigns.save(tx,key,previous,next,previous.submittedBy);
            await audit(tx,'store-campaign',key,action,actor.username,saved.revision,previous,next);
            return storeCampaignView(saved);
        },true);},
        async getDrafts(kind:EntityType) {return transaction(async tx=>(await drafts(tx,kind)).map(decodeDraft));},
        async getSettings(target:SettingsTarget) {return transaction(async tx=>{
            const row=await draft(tx,'settings',settingsKey);
            return {id:settingsKey,revision:row?.Revision??0,...settingsView(readSettings(row),target)};
        });},
        async writeSettings(target:SettingsTarget,expected:number,value:Settings,actor:string,overwriteMixed=false) {return transaction(async tx=>{
            const previous=await draft(tx,'settings',settingsKey);
            if((previous?.Revision??0)!==expected) conflict('REVISION_CHANGED','Cấu hình đã đổi. Tải lại trước khi lưu.');
            const old=readSettings(previous);
            if(target==='all'&&!overwriteMixed&&settingsView(old,target).mixed)
                conflict('SETTINGS_MIXED_CHANNELS','Các kênh có cấu hình khác nhau. Cần xác nhận trước khi áp dụng cho tất cả.');
            for(const field of value.fields) {
                const prior=old.registry.fields.find(def=>def.key===field.key);
                if(prior&&prior.kind!==field.kind) conflict('FIELD_KIND_IMMUTABLE','Tạo mã trường mới khi thay đổi kiểu dữ liệu.');
            }
            const stored=await saveDraft(tx,'settings',settingsKey,expected+1,settingsDocument(value,old,target==='all'?channels:[target]),actor,previous);
            return {id:stored.id,revision:stored.revision,...settingsView(stored.value,target)};
        },true);},
        async write(kind:Exclude<EntityType,'settings'>,key:string|null,expected:number,value:Profile|Partner|Campaign|Service,actor:string,sourceHash?:string) {
            return transaction(async tx=>{
                const entity=key??randomUUID(), previous=await draft(tx,kind,entity);
                if((previous?.Revision??0)!==expected) conflict('REVISION_CHANGED','Bản nháp đã đổi. Tải lại trước khi lưu.');
                if(kind==='place') value=await preparePlace(tx,entity,key,expected,value as Profile,sourceHash,previous);
                return saveDraft(tx,kind,entity,expected+1,value,actor,previous);
            },true);
        },
        async importPlaces(csv:unknown,actor:string,confirmation?:string,authorize?:PortalWriteAuthorizer) {
            const input=parsePlaceImport(csv);
            if(authorize) for(const {placeId} of input) authorize(placeId===null?'create':'edit');
            return transaction(async tx=>{
                const source=new Map((await basePlaces(tx)).places.map(row=>[row.id,row]));
                const previous=new Map((await drafts(tx,'place')).map(row=>[row.EntityId.toLowerCase(),row]));
                const registry=await draft(tx,'settings',settingsKey);
                const settings=channelSettings(readSettings(registry),'web');
                const rows=input.map(({line,placeId,patch})=>{
                    const base=placeId?source.get(placeId):undefined;
                    const draftRow=placeId?previous.get(placeId):undefined;
                    const saved=draftRow?decodeDraft<Profile>(draftRow).value:{};
                    const revision=draftRow?.Revision??0;
                    const value=mergeProfile(saved,patch);
                    const identity=placeId??'00000000-0000-4000-8000-000000000000';
                    const [after]=buildPlaces(base?[base]:[],[{id:identity,revision:revision+1,value}]);
                    const before=placeId?buildPlaces(base?[base]:[],draftRow?[{id:identity,revision,value:saved}]:[])[0]:null;
                    let issue:string|null=null;
                    if(placeId&&!base&&!draftRow) issue='Không tìm thấy Place ID.';
                    else if(after.active&&!Object.values(after.names).some(Boolean)) issue='Địa điểm đang hoạt động cần có tên.';
                    else if(!settings.types.some(type=>type.key===after.type)) issue='Loại địa điểm chưa có trong danh mục cấu hình.';
                    else if(placeId&&snapshotDigest(value)===snapshotDigest(saved)) issue='Bản nháp đã có các giá trị này.';
                    else if(after.active) {
                        try {validatePlaceExtras(after,settings);}catch(error) {
                            if(!(error instanceof PortalError)) throw error;
                            issue=error.message;
                        }
                    }
                    const fields=Object.keys(patch).flatMap(key=>['names','descriptions'].includes(key)?
                        Object.keys(patch[key]).map(locale=>`${key}.${locale}`):[key]);
                    const read=(place:Place|null,field:string)=>{
                        const [key,locale]=field.split('.');
                        return (locale?place?.[key]?.[locale]:place?.[key])??null;
                    };
                    const changes=fields.map(field=>({field,before:read(before,field),after:read(after,field)}));
                    return {line,placeId,revision,value,draftRow,sourceHash:snapshotDigest(base??null),issue,
                        review:{line,placeId,revision,name:after.names.vi??Object.values(after.names).find(Boolean)??'',changes,issue}};
                });
                const digest=snapshotDigest({site,actor,csv,registryRevision:registry?.Revision??0,
                    rows:rows.map(({line,placeId,revision,sourceHash,value,issue})=>({line,placeId,revision,sourceHash,value,issue}))});
                const ready=rows.every(row=>!row.issue);
                // The same all-or-none import receipt also prevents replay of rows without a PlaceId.
                const [receipt]=(await scoped(tx).input('digest',types.Char(64),digest).query(`SELECT TOP(1) EventId
                    FROM dbo.AuditLogs WHERE SiteId=@site AND EntityType='place-import' AND Action='apply'
                    AND JSON_VALUE(AfterJson,'$.digest')=@digest;`)).recordset;
                if(!confirmation) return {digest,ready:ready&&!receipt,rows:rows.map(row=>row.review),applied:null};
                if(confirmation!==digest||!ready||receipt) conflict('IMPORT_PREVIEW_CHANGED','Bản xem trước đã đổi, có lỗi hoặc đã được áp dụng. Kiểm tra lại tệp.');
                const applied=[];
                for(const row of rows) {
                    const key=row.placeId??randomUUID();
                    if(!row.placeId&&source.has(key)) conflict('IMPORT_PREVIEW_CHANGED','Mã địa điểm mới đã tồn tại. Thử áp dụng lại.');
                    const {revision}=await saveDraft(tx,'place',key,row.revision+1,row.value,actor,row.draftRow);
                    applied.push({line:row.line,placeId:key,revision});
                }
                await audit(tx,'place-import',randomUUID(),'apply',actor,null,null,{digest,applied});
                return {digest,ready:true,rows:rows.map(row=>row.review),applied};
            },confirmation!==undefined);
        },
        async listPlaceProposals(partnerId:string) {return transaction(async tx=>{
            const rows=(await scoped(tx).input('partner',types.UniqueIdentifier,partnerId).query(`SELECT TOP(60) StateJson,PayloadJson
                FROM dbo.ContentProposals WHERE SiteId=@site AND PartnerId=@partner ORDER BY UpdatedAt DESC,ProposalId;`)).recordset;
            return rows.map(row=>({proposal:JSON.parse(row.StateJson) as Proposal,payload:JSON.parse(row.PayloadJson)}));
        });},
        async submitHoursProposal(partnerId:string,placeId:string,schedule:ReturnType<typeof validateOpeningSchedule>,actor:string,clock:Date) {
            return transaction(async tx=>{
                const partner=await draft(tx,'partner',partnerId);
                const value=partner?decodeDraft<Partner>(partner).value:null;
                const represented=representedPartner(actor,partnerId,value);
                const source=(await basePlaces(tx)).places.find(row=>row.id===placeId);
                const current=await draft(tx,'place',placeId),revision=current?.Revision??0;
                if(!source&&!current) missing('Không tìm thấy địa điểm.');
                const effective=current?decodeDraft<Profile>(current).value:{};
                if(effective.active===false) conflict('PLACE_INACTIVE','Địa điểm đã ngừng hiển thị.');
                const payload={schedule,before:effective.schedule??null};
                const id=randomUUID(),tick=clock.getTime();
                const started=createProposal(represented,{id,target:{kind:'place',siteId:site,partnerId,placeId},baseRevision:revision,
                    change:{kind:'opening-hours',contentHash:snapshotDigest(payload),assetIds:[]}},tick);
                const proposal=transitionProposal(started,represented,{type:'submit',expectedRevision:started.revision},{now:tick,currentBaseRevision:revision});
                await byRelease(tx,id).input('place',types.UniqueIdentifier,placeId).input('partner',types.UniqueIdentifier,partnerId)
                    .input('source',types.Char(64),snapshotDigest(source??null)).input('actor',types.NVarChar(200),actor)
                    .input('revision',types.Int,proposal.revision).input('state',types.NVarChar(types.MAX),JSON.stringify(proposal))
                    .input('payload',types.NVarChar(types.MAX),JSON.stringify(payload)).query(`INSERT dbo.ContentProposals
                        (SiteId,ProposalId,PlaceId,PartnerId,SourceHash,Author,Revision,StateJson,PayloadJson)
                        VALUES(@site,@id,@place,@partner,@source,@actor,@revision,@state,@payload);`);
                await audit(tx,'proposal',id,'submit',actor,proposal.revision,null,{placeId,partnerId});
                return {proposal,payload};
            },true);
        },
        async reviewHoursProposal(key:string,action:'approve'|'reject'|'request-changes'|'apply',expected:number,actor:string,clock:Date) {
            return transaction(async tx=>{
                const [row]=(await byRelease(tx,key).query(`SELECT StateJson,PayloadJson,SourceHash,Author,Revision
                    FROM dbo.ContentProposals WHERE SiteId=@site AND ProposalId=@id;`)).recordset;
                if(!row) return missing('Không tìm thấy đề xuất.');
                const previous=JSON.parse(row.StateJson) as Proposal,payload=JSON.parse(row.PayloadJson);
                if(snapshotDigest(payload)!==previous.change.contentHash||row.Revision!==previous.revision||row.Author!==previous.authorId)
                    throw new PortalError(409,'PROPOSAL_INTEGRITY','Nội dung đề xuất không khớp.');
                const current=await draft(tx,'place',previous.target.placeId);
                const source=(await basePlaces(tx)).places.find(place=>place.id===previous.target.placeId);
                const value=current?decodeDraft<Profile>(current).value:{};
                if((action==='approve'||action==='apply')&&row.SourceHash!==snapshotDigest(source??null))
                    conflict('SOURCE_CHANGED','Dữ liệu nền đã đổi. Tạo đề xuất mới sau khi đối chiếu.');
                const partner=await draft(tx,'partner',previous.target.partnerId);
                const reviewer={id:actor,role:action==='apply'?'publisher' as const:'reviewer' as const,status:'active' as const,siteIds:[site]};
                const authorIsActive=await reviewerIsActive(tx,previous.authorId);
                if(action==='apply'&&!await reviewerIsActive(tx,previous.reviewedBy)) conflict('APPROVAL_REVOKED','Tài khoản duyệt không còn quyền.');
                const author=representedPartner(previous.authorId,previous.target.partnerId,partner&&authorIsActive?decodeDraft<Partner>(partner).value:null);
                const revision=current?.Revision??0;
                const proposal=transitionProposal(previous,reviewer,{type:action,expectedRevision:expected},
                    {now:clock.getTime(),currentBaseRevision:revision,author});
                if(action==='apply') await saveDraft(tx,'place',previous.target.placeId,revision+1,
                    mergeProfile(value,{schedule:validateOpeningSchedule(payload.schedule)}),actor,current);
                await byRelease(tx,key).input('revision',types.Int,proposal.revision).input('state',types.NVarChar(types.MAX),JSON.stringify(proposal))
                    .query(`UPDATE dbo.ContentProposals SET Revision=@revision,StateJson=@state,UpdatedAt=SYSUTCDATETIME()
                        WHERE SiteId=@site AND ProposalId=@id;`);
                await audit(tx,'proposal',key,action,actor,proposal.revision,{state:previous.state},{state:proposal.state});
                return {proposal,payload};
            },true);
        },
        async history(kind:EntityType,key:string) {return transaction(async tx=>{
            const rows=(await rev(tx,kind,key).query(`SELECT TOP(50) Action AS action,Revision AS revision,Actor AS actor,OccurredAt AS occurredAt
                FROM dbo.AuditLogs WHERE SiteId=@site AND EntityType=@kind AND EntityId=@id ORDER BY EventId DESC;`)).recordset;
            return rows;
        });},
        async releases(target:Channel) {return transaction(async tx=>({head:await head(tx,target),
            releases:(await byChannel(tx,target).query<ReleaseRow>(`SELECT TOP(60) ${releaseColumns}
                FROM dbo.ContentReleases WHERE SiteId=@site AND ChannelId=@channel ORDER BY CreatedAt DESC,ReleaseId;`)).recordset.map(releaseView)}));},
        async prepare(target:Channel,label:string,expectedRevision:number,actor:string,restoreId:string|null) {
            return transaction(tx=>prepareRelease(tx,target,label,expectedRevision,actor,restoreId),true);
        },
        async prepareAll(label:string,expectedRevisions:Record<Channel,number>,actor:string) {
            return transaction(async tx=>{
                const releases=[];
                for(const target of channels) releases.push(await prepareRelease(tx,target,label,expectedRevisions[target],actor,null));
                return {releases};
            },true);
        },
        async candidate(key:string) {return transaction(async tx=>{
            const row=await exactRelease(tx,key),content=snapshotFrom(row);
            return {release:releaseView(row),counts:{places:content.places.filter(x=>x.active).length,partners:content.partners.length,
                campaigns:content.campaigns.length,assets:content.assets.length,services:content.services?.length??0},
                changedPlaces:content.places.filter(x=>x.revision>0).map(x=>({id:x.id,name:x.names.vi,revision:x.revision})),
                campaigns:content.campaigns.map(x=>({id:x.id,name:x.value.name,revision:x.revision}))};
        });},
        async releaseAction(key:string,action:ReleaseAction,digest:string,actor:string,runAt?:Date) {
            return transaction(async tx=>{
                const row=await exactRelease(tx,key);
                checkedSnapshot(row,digest);
                return applyReleaseAction(tx,row,action,digest,actor,runAt);
            },true);
        },
        async releaseActionAll(anchor:ReleaseTarget,action:BulkReleaseAction,targets:ReleaseTarget[],actor:string) {
            if(targets.length!==channels.length||new Set(targets.map(target=>target.id)).size!==channels.length||
                !targets.some(target=>target.id===anchor.id&&target.digest===anchor.digest))
                invalid('Cần chỉ định ba bản phát hành khác nhau và mã khớp với bản phát hành trên đường dẫn.');
            return transaction(async tx=>{
                const rows=new Map<Channel,{row:ReleaseRow;digest:string}>();
                for(const target of targets) {
                    const row=await exactRelease(tx,target.id);
                    if(!channels.includes(row.ChannelId)||rows.has(row.ChannelId)||row.RestoredFrom)
                        invalid('Chọn một bản phát hành không khôi phục cho mỗi kênh web, kiosk và mobile.');
                    const content=checkedSnapshot(row,target.digest);
                    await verifyPins(tx,target.id,content.assets);
                    rows.set(row.ChannelId,{row,digest:target.digest});
                }
                const results=[];
                for(const target of channels) {
                    const {row,digest}=rows.get(target)!;
                    results.push({channel:target,...await applyReleaseAction(tx,row,action,digest,actor)});
                }
                return action==='publish'?{heads:results}:{releases:results};
            },true);
        },
        async runDue() {
            await assertPortalReleaseDatabase(pool);
            const rows=(await scoped(pool).query<{ReleaseId:string}>(`SELECT TOP(10) ReleaseId FROM dbo.ContentReleases
                WHERE SiteId=@site AND State='scheduled' AND RunAt<=SYSUTCDATETIME() ORDER BY RunAt,CreatedAt;`)).recordset;
            let processed=0, failure:unknown;
            for(const item of rows) try {processed+=await transaction(async tx=>{
                const row=await exactRelease(tx,item.ReleaseId);
                if(row.State!=='scheduled') return 0;
                const current=await head(tx,row.ChannelId);
                if(current.revision===row.ExpectedHead&&await reviewerIsActive(tx,row.ReviewedBy)) await activate(tx,row,'system:scheduler');
                else {
                    await byRelease(tx,row.ReleaseId).query(`UPDATE dbo.ContentReleases SET State='superseded' WHERE SiteId=@site AND ReleaseId=@id;`);
                    await audit(tx,'release',row.ReleaseId,'superseded','system:scheduler',current.revision,null,{releaseId:current.releaseId});
                }
                return 1;
            },true);} catch(error) {failure??=error;}
            if(failure) throw failure;
            return processed;
        },
        async suppressCampaign(key:string,suppressed:boolean,actor:string) {return transaction(async tx=>{
            if(!await draft(tx,'campaign',key)) missing('Không tìm thấy chương trình ưu đãi.');
            await byRelease(tx,key).input('on',types.Bit,suppressed).query(`IF @on=1 BEGIN
                IF NOT EXISTS (SELECT 1 FROM dbo.CampaignSuppressions WHERE SiteId=@site AND CampaignId=@id)
                    INSERT dbo.CampaignSuppressions(SiteId,CampaignId) VALUES(@site,@id);
                END ELSE DELETE dbo.CampaignSuppressions WHERE SiteId=@site AND CampaignId=@id;`);
            await audit(tx,'campaign',key,suppressed?'suppress':'unsuppress',actor,null,null,{suppressed});
            return {id:key,suppressed};
        },true);},
        async published(target:Channel) {return transaction(async tx=>{
            const current=await head(tx,target);
            if(!current.releaseId) return {...current,content:null,suppressions:new Set<string>()};
            const row=await exactRelease(tx,current.releaseId);
            if(row.ChannelId!==target||row.State!=='published') throw new PortalError(503,'RELEASE_INTEGRITY','Kênh không có bản hợp lệ.');
            const suppressed=(await scoped(tx).query<{CampaignId:string}>(`SELECT CampaignId FROM dbo.CampaignSuppressions WHERE SiteId=@site;`)).recordset;
            const content=snapshotFrom(row);
            if(storeWorkspace) content.campaigns=projectStoreCampaigns(content.campaigns,await storeCampaigns.published(tx),storeIds(content.places),target);
            return {...current,content,suppressions:new Set(suppressed.map(x=>x.CampaignId.toLowerCase()))};
        });},
        async readMedia(target:Channel,ref:Ref,allowed:(snapshot:Snapshot,suppressions:Set<string>,ref:Ref)=>boolean) {return transaction(async tx=>{
            const current=await head(tx,target);
            if(!current.releaseId) return missing();
            const row=await exactRelease(tx,current.releaseId),content=snapshotFrom(row);
            const suppressed=(await scoped(tx).query<{CampaignId:string}>(`SELECT CampaignId FROM dbo.CampaignSuppressions WHERE SiteId=@site;`)).recordset;
            if(row.ChannelId!==target||row.State!=='published'||!allowed(content,new Set(suppressed.map(x=>x.CampaignId.toLowerCase())),ref)) return missing();
            return approveAsset(tx,ref);
        });},
        async recordMetric(target:Channel,releaseId:string,key:string,kind:string,entityId:string|null) {return transaction(async tx=>{
            if((await head(tx,target)).releaseId!==releaseId) conflict('RELEASE_CHANGED','Bản phát hành đã đổi.');
            const [{accepted}]=(await byChannel(tx,target).input('id',types.UniqueIdentifier,key).input('kind',types.VarChar(20),kind)
                .input('release',types.UniqueIdentifier,releaseId).input('entity',types.UniqueIdentifier,entityId).query(`
                DECLARE @today date=CONVERT(date,DATEADD(hour,7,SYSUTCDATETIME()));
                IF EXISTS(SELECT 1 FROM dbo.UsageMetrics WHERE SiteId=@site AND EventId=@id)
                BEGIN SELECT 0 AS accepted; RETURN; END;
                IF (SELECT COUNT_BIG(*) FROM dbo.UsageMetrics WHERE SiteId=@site AND BucketDate=@today AND ChannelId=@channel)>=10000
                BEGIN SELECT 0 AS accepted; RETURN; END;
                INSERT dbo.UsageMetrics(SiteId,EventId,BucketDate,ChannelId,EventType,ReleaseId,EntityId)
                    VALUES(@site,@id,@today,@channel,@kind,@release,@entity);
                SELECT 1 AS accepted;`)).recordset;
            return {accepted:Boolean(accepted)};
        },true);},
        async metrics({days,target,detail,asOfDay}:{days:number;target:Channel|null;detail:boolean;asOfDay:string}) {return transaction(async tx=>{
            const columns=detail?',ReleaseId,EntityId':'';
            const projection=detail?',LOWER(CONVERT(char(36),ReleaseId)) AS releaseId,LOWER(CONVERT(char(36),EntityId)) AS entityId':'';
            const {recordset}=await scoped(tx).input('days',types.Int,days).input('channel',types.VarChar(12),target)
                .input('asOfDay',types.VarChar(10),asOfDay)
                .query(`SELECT CONVERT(char(10),BucketDate,23) AS day,ChannelId AS channel,EventType AS kind,COUNT(*) AS total${projection}
                FROM dbo.UsageMetrics WHERE SiteId=@site AND (@channel IS NULL OR ChannelId=@channel)
                  AND BucketDate BETWEEN DATEADD(day,1-@days,CONVERT(date,@asOfDay,23)) AND CONVERT(date,@asOfDay,23)
                GROUP BY BucketDate,ChannelId,EventType${columns} ORDER BY BucketDate DESC,ChannelId,EventType${columns};`);
            return recordset;
        });},
        async pruneMetrics() {return transaction(async tx=>{
            await scoped(tx).query(`DELETE TOP(10000) FROM dbo.UsageMetrics WHERE SiteId=@site
                AND BucketDate<DATEADD(day,-29,CONVERT(date,DATEADD(hour,7,SYSUTCDATETIME())));`);
        },true);},
        async startBooking(scope:BookingScope,serviceId:string,actionKey:string,idempotencyKey:string,releaseId:string,clock:Date) {return transaction(async tx=>{
            const current=await head(tx,scope.channel);
            if(current.releaseId!==releaseId) conflict('RELEASE_CHANGED','Bản phát hành đã đổi. Tải lại dữ liệu.');
            const service=snapshotFrom(await exactRelease(tx,releaseId)).services?.find(row=>row.id===serviceId);
            const action=service?.value.actions.find(row=>row.key===actionKey&&row.kind==='external-booking');
            if(!service||!action) return missing('Không tìm thấy liên kết đặt chỗ.');
            const policy={service:{id:service.id,siteId:site,value:service.value},allowedOrigins:[new URL(action.url).origin]};
            const request=()=>byChannel(tx,scope.channel).input('subject',types.Char(64),scope.subjectId)
                .input('key',types.UniqueIdentifier,idempotencyKey);
            const where='SiteId=@site AND ChannelId=@channel AND SubjectHash=@subject AND IdempotencyKey=@key';
            const [saved]=(await request().query(`SELECT BookingJson FROM dbo.BookingRequests WITH (UPDLOCK,HOLDLOCK) WHERE ${where};`)).recordset;
            const now=clock.getTime();
            const previous=saved?JSON.parse(saved.BookingJson) as BookingIntent:undefined;
            const intent=createBookingIntent({id:randomUUID(),scope,serviceId,actionKey,idempotencyKey,expiresAt:now+30*60*1000},policy,now,previous);
            const result=handoffBookingIntent(intent,scope,policy,now);
            await request().input('intent',types.UniqueIdentifier,result.intent.id).input('value',types.NVarChar(types.MAX),JSON.stringify(result.intent))
                .input('expires',types.DateTime2,new Date(result.intent.expiresAt)).query(`IF EXISTS(SELECT 1 FROM dbo.BookingRequests WHERE ${where})
                    UPDATE dbo.BookingRequests SET BookingJson=@value WHERE ${where};
                    ELSE INSERT dbo.BookingRequests(SiteId,ChannelId,SubjectHash,IdempotencyKey,IntentId,BookingJson,ExpiresAt)
                    VALUES(@site,@channel,@subject,@key,@intent,@value,@expires);`);
            return result;
        },true);},
        async bookingStatus(scope:BookingScope,intentId:string,cancel:boolean,clock:Date) {return transaction(async tx=>{
            const request=()=>byChannel(tx,scope.channel).input('subject',types.Char(64),scope.subjectId).input('intent',types.UniqueIdentifier,intentId);
            const where='SiteId=@site AND ChannelId=@channel AND SubjectHash=@subject AND IntentId=@intent';
            const [saved]=(await request().query(`SELECT BookingJson FROM dbo.BookingRequests WITH (UPDLOCK,HOLDLOCK) WHERE ${where};`)).recordset;
            if(!saved) return missing('Không tìm thấy yêu cầu đặt chỗ.');
            const intent=JSON.parse(saved.BookingJson) as BookingIntent;
            const next=cancel?cancelBookingIntent(intent,scope,clock.getTime()):expireBookingIntent(intent,clock.getTime());
            if(next!==intent) await request().input('value',types.NVarChar(types.MAX),JSON.stringify(next))
                .query(`UPDATE dbo.BookingRequests SET BookingJson=@value WHERE ${where};`);
            return next;
        },true);},
        async pruneBookingIntents(clock:Date) {return transaction(async tx=>{
            await scoped(tx).input('cutoff',types.DateTime2,new Date(clock.getTime()-7*86400000)).query(
                `DELETE FROM dbo.BookingRequests WHERE SiteId=@site AND ExpiresAt<@cutoff;`);
        },true);},
        async writeProvider(value:ProviderProfile,expected:number,actor:string) {return transaction(async tx=>{
            const request=()=>scoped(tx).input('key',types.NVarChar(160),value.key);
            const [current]=(await request().query(`SELECT Revision FROM dbo.Providers WITH (UPDLOCK,HOLDLOCK)
                WHERE SiteId=@site AND ProviderKey=@key;`)).recordset;
            if((current?.Revision??0)!==expected) conflict('PROVIDER_REVISION_CHANGED','Cấu hình nguồn đã thay đổi. Tải lại trước khi lưu.');
            const revision=expected+1;
            await request().input('revision',types.Int,revision).input('value',types.NVarChar(types.MAX),JSON.stringify(value))
                .input('actor',types.NVarChar(200),actor).query(`IF EXISTS(SELECT 1 FROM dbo.Providers WHERE SiteId=@site AND ProviderKey=@key)
                    UPDATE dbo.Providers SET Revision=@revision,ProfileJson=@value,UpdatedBy=@actor,UpdatedAt=SYSUTCDATETIME() WHERE SiteId=@site AND ProviderKey=@key;
                    ELSE INSERT dbo.Providers(SiteId,ProviderKey,Revision,ProfileJson,UpdatedBy) VALUES(@site,@key,@revision,@value,@actor);`);
            return {revision,value};
        },true);},
        async providerOverview(clock:Date) {return transaction(async tx=>{
            const profiles=(await scoped(tx).query(`SELECT Revision,ProfileJson,UpdatedAt,UpdatedBy FROM dbo.Providers
                WHERE SiteId=@site ORDER BY ProviderKey;`)).recordset.map(row=>({revision:row.Revision,value:JSON.parse(row.ProfileJson) as ProviderProfile,
                    updatedAt:row.UpdatedAt,updatedBy:row.UpdatedBy}));
            const services=(await drafts(tx,'service')).map(decodeDraft<Service>).filter(row=>row.value.active);
            const states=(await scoped(tx).query(`SELECT ServiceId,ResourceKey,MappingHash,PeriodKey,EventJson
                FROM dbo.ServiceAvailability WHERE SiteId=@site;`)).recordset;
            const mappings=services.flatMap(service=>service.value.resources.filter(resource=>resource.externalRef).map(resource=>{
                const matching=states.filter(row=>String(row.ServiceId).toLowerCase()===service.id&&row.ResourceKey===resource.key&&
                    row.MappingHash===snapshotDigest(resource.externalRef));
                const observations=matching.map(row=>{const event=JSON.parse(row.EventJson) as AvailabilityEvent;
                    return {period:row.PeriodKey,sequence:event.sequence,observedAt:event.observedAt,
                        status:projectAvailability(event,clock,event.kind==='parking'?120000:900000).status};});
                return {serviceId:service.id,serviceName:service.value.names.vi??service.id,resourceKey:resource.key,resourceName:resource.label,
                    providerKey:resource.externalRef!.providerKey,observations};
            }));
            return {profiles,mappings};
        });},
        async acceptAvailability(event:AvailabilityEvent,actor:string,clock:Date) {return transaction(async tx=>{
            if(Date.parse(event.observedAt)>clock.getTime()+30000) invalid('Thời điểm quan sát đi trước đồng hồ quá 30 giây.');
            const [profile]=(await scoped(tx).input('key',types.NVarChar(160),event.providerId).query(`SELECT ProfileJson FROM dbo.Providers
                WHERE SiteId=@site AND ProviderKey=@key;`)).recordset;
            if(profile&&!(JSON.parse(profile.ProfileJson) as ProviderProfile).active)
                conflict('PROVIDER_DISABLED','Nguồn kết nối đang tắt.');
            const service=await draft(tx,'service',event.serviceId);
            const value=service?decodeDraft<Service>(service).value:null;
            const scope=value?.resources.find(resource=>resource.key===event.resourceKey);
            if(!value?.active||value.kind!==event.kind||!scope?.externalRef||scope.externalRef.providerKey!==event.providerId)
                conflict('AVAILABILITY_MAPPING_REQUIRED','Sự kiện không khớp nguồn đã gán cho tài nguyên.');
            const digest=snapshotDigest(event),mapping=snapshotDigest(scope.externalRef);
            const receipt=()=>scoped(tx).input('provider',types.NVarChar(160),event.providerId).input('event',types.NVarChar(160),event.eventId);
            const [received]=(await receipt().query(`SELECT ContentHash FROM dbo.AvailabilityEvents
                WHERE SiteId=@site AND ProviderId=@provider AND EventId=@event;`)).recordset;
            if(received) {
                if(received.ContentHash!==digest) conflict('AVAILABILITY_EVENT_CONFLICT','Mã sự kiện đã dùng cho nội dung khác.');
                return {decision:'duplicate',accept:false};
            }
            const period=event.kind==='hotel'?`${event.data.checkIn}/${event.data.checkOut}`:'';
            const record=()=>byRelease(tx,event.serviceId).input('resource',types.NVarChar(160),event.resourceKey)
                .input('map',types.Char(64),mapping).input('period',types.VarChar(21),period);
            const where='SiteId=@site AND ServiceId=@id AND ResourceKey=@resource AND MappingHash=@map AND PeriodKey=@period';
            const [state]=(await record().query(`SELECT EventJson FROM dbo.ServiceAvailability WHERE ${where};`)).recordset;
            const result=decideAvailabilityEvent(state?JSON.parse(state.EventJson):null,event);
            if(result.decision==='conflict') conflict('AVAILABILITY_EVENT_CONFLICT','Số thứ tự hoặc nội dung không khớp luồng đã nhận.');
            await receipt().input('digest',types.Char(64),digest).query(`INSERT dbo.AvailabilityEvents(SiteId,ProviderId,EventId,ContentHash)
                VALUES(@site,@provider,@event,@digest);`);
            if(result.accept) await record().input('json',types.NVarChar(types.MAX),JSON.stringify(event)).query(`
                IF EXISTS(SELECT 1 FROM dbo.ServiceAvailability WHERE ${where})
                    UPDATE dbo.ServiceAvailability SET EventJson=@json WHERE ${where};
                ELSE INSERT dbo.ServiceAvailability(SiteId,ServiceId,ResourceKey,MappingHash,PeriodKey,EventJson)
                    VALUES(@site,@id,@resource,@map,@period,@json);`);
            await audit(tx,'availability',event.serviceId,'receive',actor,null,null,{decision:result.decision,resourceKey:event.resourceKey});
            return result;
        },true);},
        async serviceEvents(releaseId:string,target:Channel,serviceId:string,resources:Service['resources'],period:string) {
            return transaction(async tx=>{
                if((await head(tx,target)).releaseId!==releaseId) conflict('RELEASE_CHANGED','Bản phát hành đã đổi.');
                const matches=new Map(resources.filter(resource=>resource.externalRef).map(resource=>[resource.key,snapshotDigest(resource.externalRef)]));
                const rows=(await byRelease(tx,serviceId).input('period',types.VarChar(21),period).query(`
                    SELECT ResourceKey,MappingHash,EventJson FROM dbo.ServiceAvailability
                    WHERE SiteId=@site AND ServiceId=@id AND PeriodKey=@period;`)).recordset;
                return rows.filter(row=>matches.get(row.ResourceKey)===row.MappingHash).map(row=>JSON.parse(row.EventJson) as AvailabilityEvent);
            });
        }
    };
}

export function validatePlaceExtras(place:Place,settings:Settings) {
    const extras=place.extras??{};
    const fields=settings.fields.filter(field=>!field.types.length||field.types.includes(place.type));
    for(const field of fields) {
        const value=extras[field.key];
        if(value==null) {
            if(field.required) conflict('REQUIRED_CUSTOM_FIELD',`Cần nhập trường ${field.label} cho địa điểm ${place.names.vi??place.id}.`);
        } else if(typeof value!==(field.kind==='link'||field.kind==='text'?'string':field.kind))
            invalid(`Kiểu dữ liệu của ${field.label} không hợp lệ.`);
        if(field.kind==='link'&&typeof value==='string') {
            try {const parsed=new URL(value);if(!['http:','https:'].includes(parsed.protocol)||parsed.username||parsed.password) throw Error();}
            catch {invalid(`Đường dẫn của ${field.label} không hợp lệ.`);}
        }
    }
}

export function validateProfileExtensions(profile:Profile) {
    if('gallery' in profile) profile.gallery=validateGallery(profile.gallery);
    if('schedule' in profile) profile.schedule=validateOpeningSchedule(profile.schedule);
    return profile;
}
