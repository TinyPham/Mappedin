import type {Application,RequestHandler} from 'express';
import type sql from 'mssql';
import {hashJson,ReleaseError} from '../releases/manifest';
import {stagingTransaction} from '../releases/manifestRepository';
import {PlaceReadError,validatePlaceId,validateSourceScope} from '../places/placeRepository';
import {hashPlaceContent,projectPlaceContent} from '../places/placeContentModel';

type Row=Record<string,any>;
export type ImpactEvidence={place:Row;duplicates:Row[];conflict:Row|null;sourceContentRows:Row[];
    draft:Row|null;references:Record<string,Row[]>};
const referenceFields:Record<string,{table:string;relation:string;directBinding:boolean;fields:string[]}>={
    areaInformation:{table:'AreaInformation',relation:'area-id',directBinding:true,fields:['InformationID','AreaListID','RowSha256']},
    areaCategory:{table:'AreaCategory',relation:'area-id',directBinding:true,fields:['AssignmentID','AreaListID','SubCategoryID','CategoryID','SubCategoryName','CategoryName']},
    areaColor:{table:'AreaColorOverrides',relation:'mappedin-id',directBinding:false,fields:['AreaColorID','MappedinID','ColorHex','UpdatedAt']},
    areaVisual:{table:'AreaVisualOverrides',relation:'mappedin-id',directBinding:false,fields:['MappedinID','RowSha256','UpdatedAt']},
    kioskDevices:{table:'KioskDevices',relation:'mappedin-id',directBinding:false,fields:['KioskId','OriginType','OriginMappedinID','FloorId','IsActive','UpdatedAt']},
    flightGate:{table:'FlightGateNavigationMap',relation:'area-id-or-mappedin-id',directBinding:false,fields:['GateNo','AreaListID','MappedinID','IsActive','UpdatedAt']},
    flightBelt:{table:'FlightBeltNavigationMap',relation:'area-id-or-mappedin-id',directBinding:false,fields:['BeltNo','AreaListID','MappedinID','IsActive','UpdatedAt']},
    flightCheckIn:{table:'FlightCheckInCounterNavigationMap',relation:'area-id-or-mappedin-id',directBinding:false,fields:['CheckInIsland','CounterNo','AreaListID','MappedinID','IsActive','UpdatedAt']},
    models3D:{table:'Models3D',relation:'floor-scope',directBinding:false,fields:['Model3DID','UUID','FloorId','Revision','IsActive','IsDeleted','DisplayWebsite','UpdatedAt']},
    locationAsset:{table:'LocationAsset',relation:'floor-scope',directBinding:false,fields:['Id','UUID','FloorId','IsActive','IsDeleted','UpdatedAt']}
};
const scalar=(value:any)=>value instanceof Date?value.toISOString():
    value===null||['string','number','boolean'].includes(typeof value)?value:null;
const pick=(value:Row,keys:string[])=>Object.fromEntries(keys.map(key=>[key,scalar(value[key]??null)]));
const stableRows=(rows:Row[])=>rows.map(row=>({row,key:hashJson(row)})).sort((a,b)=>a.key.localeCompare(b.key)).map(item=>item.row);
const id=(value:any)=>typeof value==='string'?value.toLowerCase():value??null;

export function validateImpactInput(placeId:unknown,query:unknown):{placeId:string;sourceKey:string} {
    if(!query||typeof query!=='object'||Array.isArray(query)||Object.keys(query).some(key=>key!=='sourceKey'))
        throw new PlaceReadError(400,'INVALID_IMPACT_QUERY','Only explicit sourceKey=legacy-import:v1 is supported.');
    return {placeId:validatePlaceId(placeId).toLowerCase(),sourceKey:validateSourceScope((query as Row).sourceKey)};
}

type ImpactScope = ReturnType<typeof validateImpactInput>;

function validateRemapPreviewInput(placeId:unknown,query:unknown) {
    const allowedKeys=['sourceKey','targetPlaceId','expectedEvidenceSha256'];
    if(!query||typeof query!=='object'||Array.isArray(query)||Object.keys(query).some(key=>!allowedKeys.includes(key)))
        throw new PlaceReadError(400,'INVALID_REMAP_PREVIEW','Provide a target PlaceId and the hash of the impact report.');
    const {sourceKey,targetPlaceId,expectedEvidenceSha256}=query as Record<string,unknown>;
    const scope=validateImpactInput(placeId,{sourceKey});
    const targetId=validatePlaceId(targetPlaceId).toLowerCase();
    if(scope.placeId===targetId)
        throw new PlaceReadError(400,'SAME_REMAP_PLACE','Choose a different Place for comparison.');
    if(typeof expectedEvidenceSha256!=='string'||!/^[a-f0-9]{64}$/i.test(expectedEvidenceSha256))
        throw new PlaceReadError(400,'INVALID_IMPACT_HASH','Read the source impact report before comparing.');
    return {...scope,targetId,expectedEvidenceSha256:expectedEvidenceSha256.toLowerCase()};
}

// Projection is an allowlist even for callers of this pure helper. No opaque JSON, media URLs,
// credentials, actors or text content is returned; the graph carries IDs and hashed evidence.
export function buildImpactReport(evidence:ImpactEvidence) {
    const p=evidence.place;
    const candidates=stableRows(evidence.duplicates.map(row=>({placeId:id(row.PlaceId),
        areaListId:row.AreaListID,mappedinId:row.MappedinID??null,sourceDuplicateCount:row.DuplicateCount??null})));
    const mappedinIds=[...new Set([p.MappedinID,p.SourceMappedinID].filter(value=>typeof value==='string'&&value.length))];
    // SQL partitioning uses the actual database collation; JS string equality must not
    // erase ambiguity where IDs differ only by case, trailing spaces or collation rules.
    const duplicateMappedinId=evidence.duplicates.some(row=>row.DuplicateCount>1)
        || mappedinIds.some(value=>new Set(candidates.filter(row=>row.mappedinId===value).map(row=>row.areaListId)).size>1);
    const bindingDrift=p.SourceAreaListID!==p.LegacyAreaListID || (p.SourceMappedinID??null)!==(p.MappedinID??null)
        || (p.BindingSourceFloorKey??null)!==(p.SourceFloorKey??null)
        || (p.CurrentAreaListID!==undefined&&p.CurrentAreaListID!==p.LegacyAreaListID);
    const sourceHash=evidence.sourceContentRows.length===1?hashPlaceContent(projectPlaceContent(evidence.sourceContentRows[0])):null;
    const source={sourceArtifactId:id(p.SourceArtifactId),sourceKey:p.SourceKey,sourceKind:p.SourceKind,published:Boolean(p.IsPublished)};
    const references=Object.fromEntries(Object.entries(referenceFields).map(([name,spec])=>{
        const rows=stableRows((evidence.references[name]||[]).map(row=>pick(row,spec.fields)));
        return [name,{table:spec.table,relation:spec.relation,directBinding:spec.directBinding,
            ambiguous:duplicateMappedinId&&spec.relation.includes('mappedin-id'),count:rows.length,sha256:hashJson(rows),rows}];
    }));
    const blockers=[
        {code:'WP04_VENDOR_ARTIFACT_REQUIRED',detail:'Vendor geometry artifact verification is outside this read-only slice.'},
        {code:'WP04_VENDOR_LICENSE_REQUIRED',detail:'Vendor artifact/license approval is required before any geometry switch.'},
        {code:'WP07_APPLY_NOT_IMPLEMENTED',detail:'This slice provides read-only impact evidence; applying mapping changes is not implemented.'}
    ];
    if(p.IdentityKind==='legacy_unknown') blockers.push({code:'LEGACY_UNKNOWN_IDENTITY',detail:'Legacy identity classification is not approved for remapping in this slice.'});
    if(duplicateMappedinId) blockers.push({code:'DUPLICATE_MAPPEDIN_ID',detail:'The source ID has multiple stable Place candidates; no canonical candidate was selected.'});
    if(bindingDrift) blockers.push({code:'CURRENT_BINDING_DRIFT',detail:'Current legacy identity or floor differs from its pinned binding.'});
    if(p.SourceFloorKey&&!p.CurrentFloorId) blockers.push({code:'CURRENT_FLOOR_UNRESOLVED',detail:'The current source floor has no registry match; the bound floor was not substituted.'});
    if(sourceHash===null) blockers.push({code:'AMBIGUOUS_INFORMATION',detail:'Source content hash is unavailable because source information is not singular.'});
    if(evidence.draft&&sourceHash!==evidence.draft.BaseContentHash) blockers.push({code:'SOURCE_CONTENT_DRIFT',detail:'The saved draft base hash differs from current source content.'});
    if(p.Lifecycle!=='published'||!p.IsPublished) blockers.push({code:'SOURCE_PLACE_UNAVAILABLE',detail:'The source or Place is not currently published.'});
    const report={mode:'staging-impact-read-only',readOnly:true,placeId:id(p.PlaceId),
        source:{...source,metadataSha256:hashJson(source)},
        identity:{placeId:id(p.PlaceId),areaListId:p.LegacyAreaListID,mappedinId:p.MappedinID??null,identityKind:p.IdentityKind,lifecycle:p.Lifecycle},
        currentBinding:{bindingVersionId:p.BindingVersionId,sourceArtifactId:id(p.SourceArtifactId),versionNo:p.VersionNo,
            releaseState:p.ReleaseState,sourceAreaListId:p.SourceAreaListID,sourceMappedinId:p.SourceMappedinID??null,floorId:id(p.FloorId)},
        floor:{floorId:id(p.CurrentFloorId),sourceFloorKey:p.SourceFloorKey??null,
            bindingFloorId:id(p.FloorId),bindingSourceFloorKey:p.BindingSourceFloorKey??null,lifecycle:p.FloorLifecycle??null},
        content:{sourceHash,sourceHashAvailable:sourceHash!==null,draftRevision:evidence.draft?.Revision??null,
            draftBaseContentHash:evidence.draft?.BaseContentHash??null,draftSha256:evidence.draft?.DraftSha256?.toLowerCase()??null},
        references,ambiguity:{duplicateMappedinId,bindingDrift,candidates,
            recordedConflict:evidence.conflict?pick(evidence.conflict,['ResolutionState','DistinctAreaListCount']):null},
        blockers,applyAllowed:false,geometrySwitchAllowed:false,publicRuntimeAllowed:false};
    return {...report,evidenceSha256:hashJson(report)};
}

export async function readPlaceImpact(pool:sql.ConnectionPool,types:typeof import('mssql'),placeId:unknown,
    query:unknown,options:{enabled:boolean}={enabled:false}) {
    if(options.enabled!==true) throw new PlaceReadError(503,'WP07_DISABLED','WP07 staging impact reads are disabled.');
    const scope=validateImpactInput(placeId,query);
    // The existing WP05 helper guards the actual pinned DB, then acquires Shared site lock
    // before any table read. It never runs startup/schema jobs or mutates application tables.
    return stagingTransaction(pool,types,true,tx=>readImpactInTransaction(tx,types,scope));
}

async function readImpactInTransaction(tx:sql.Transaction,types:typeof import('mssql'),scope:ImpactScope) {
        const identity=(await tx.request().input('placeId',types.UniqueIdentifier,scope.placeId)
            .input('sourceKey',types.NVarChar(150),scope.sourceKey).query(`/* wp07:identity */
            SELECT p.PlaceId,p.LegacyAreaListID,p.IdentityKind,p.Lifecycle,
                s.SourceArtifactId,s.SourceKey,s.SourceKind,s.IsPublished,
                g.BindingVersionId,g.VersionNo,g.ReleaseState,g.SourceAreaListID,g.SourceMappedinID,g.FloorId,
                a.AreaListID AS CurrentAreaListID,a.MappedinID,NULLIF(LTRIM(RTRIM(a.FloorID)),N'') AS SourceFloorKey,
                bf.LegacyFloorKey AS BindingSourceFloorKey,cf.FloorId AS CurrentFloorId,cf.Lifecycle AS FloorLifecycle
            FROM dbo.PortalPlaceRegistry p
            JOIN dbo.PortalGeometryBindingVersions g ON g.PlaceId=p.PlaceId AND g.IsCurrent=1
            JOIN dbo.PortalSourceArtifacts s ON s.SourceArtifactId=g.SourceArtifactId AND s.SourceKey=@sourceKey AND s.IsPublished=1
            LEFT JOIN dbo.AreaList a ON a.AreaListID=p.LegacyAreaListID
            LEFT JOIN dbo.PortalFloorRegistry bf ON bf.FloorId=g.FloorId
            LEFT JOIN dbo.PortalFloorRegistry cf ON cf.LegacyFloorKey=NULLIF(LTRIM(RTRIM(a.FloorID)),N'')
            WHERE p.PlaceId=@placeId;`)).recordset;
        if(!identity.length) throw new PlaceReadError(404,'PLACE_NOT_FOUND','No stable Place binding exists for the requested source.');
        if(identity.length!==1) throw new PlaceReadError(409,'AMBIGUOUS_CURRENT_BINDING','The selected stable Place has multiple current bindings.');
        const p=identity[0];
        const request=()=>tx.request().input('placeId',types.UniqueIdentifier,scope.placeId)
            .input('sourceId',types.UniqueIdentifier,p.SourceArtifactId).input('areaId',types.Int,p.LegacyAreaListID)
            .input('mappedinId',types.NVarChar(100),p.MappedinID??null)
            .input('bindingMappedinId',types.NVarChar(100),p.SourceMappedinID??null)
            .input('floorKey',types.NVarChar(100),p.SourceFloorKey??null)
            .input('bindingFloorKey',types.NVarChar(100),p.BindingSourceFloorKey??null);
        // Enumerate candidates only AFTER selecting stable PlaceId. The raw ID never picks a winner.
        const duplicates=(await request().query(`/* wp07:duplicates */
            SELECT p.PlaceId,a.AreaListID,a.MappedinID,COUNT(*) OVER(PARTITION BY a.MappedinID) AS DuplicateCount
            FROM dbo.AreaList a LEFT JOIN dbo.PortalPlaceRegistry p ON p.LegacyAreaListID=a.AreaListID
            WHERE a.MappedinID IN (@mappedinId,@bindingMappedinId);`)).recordset;
        const conflicts=(await request().query(`/* wp07:conflict */
            SELECT ResolutionState,DistinctAreaListCount FROM dbo.PortalSourceIdentityConflicts
            WHERE SourceArtifactId=@sourceId AND SourceMappedinID IN (@mappedinId,@bindingMappedinId)
            ORDER BY SourceMappedinID;`)).recordset;
        const sourceContentRows=(await request().query(`/* wp07:content */
            SELECT a.VN,a.EN,a.ZH,a.JA,a.KO,i.InformationVI,i.InformationEN,i.InformationZH,i.InformationJA,i.InformationKO,
                i.LocationDetail_VN,i.LocationDetail_EN,i.LocationDetail_ZH,i.LocationDetail_JA,i.LocationDetail_KO,i.Phone,i.OpeningHours
            FROM dbo.AreaList a LEFT JOIN dbo.AreaInformation i ON i.AreaListID=a.AreaListID WHERE a.AreaListID=@areaId;`)).recordset;
        const draftReady=(await tx.request().query(`/* wp07:schema */
            SELECT CASE WHEN OBJECT_ID(N'dbo.PortalPlaceContentOverrides',N'U') IS NOT NULL THEN 1 ELSE 0 END AS draftReady;`)).recordset[0]?.draftReady;
        const drafts=draftReady?(await request().query(`/* wp07:draft */
            SELECT Revision,BaseContentHash,LOWER(CONVERT(varchar(64),HASHBYTES('SHA2_256',CONVERT(varbinary(max),OverridesJson)),2)) AS DraftSha256
            FROM dbo.PortalPlaceContentOverrides WHERE SourceArtifactId=@sourceId AND PlaceId=@placeId;`)).recordset:[];
        const sets=(await request().query(`/* wp07:references */
            SELECT i.InformationID,i.AreaListID,
                LOWER(CONVERT(varchar(64),HASHBYTES('SHA2_256',CONVERT(varbinary(max),(
                    SELECT i.InformationVI,i.InformationEN,i.InformationZH,i.InformationJA,i.InformationKO,
                        i.UIImageUrl,i.MappedinImageUrl,i.RunUrl,i.Phone,i.OpeningHours,
                        i.LocationDetail_VN,i.LocationDetail_EN,i.LocationDetail_ZH,i.LocationDetail_JA,i.LocationDetail_KO
                    FOR JSON PATH,WITHOUT_ARRAY_WRAPPER,INCLUDE_NULL_VALUES))),2)) AS RowSha256
            FROM dbo.AreaInformation i WHERE i.AreaListID=@areaId;
            SELECT ac.AssignmentID,ac.AreaListID,ac.SubCategoryID,sc.CategoryID,sc.SubCategoryName,c.CategoryName
            FROM dbo.AreaCategory ac LEFT JOIN dbo.SubCategories sc ON sc.SubCategoryID=ac.SubCategoryID
            LEFT JOIN dbo.Categories c ON c.CategoryID=sc.CategoryID WHERE ac.AreaListID=@areaId;
            SELECT AreaColorID,MappedinID,ColorHex,UpdatedAt FROM dbo.AreaColorOverrides WHERE MappedinID IN (@mappedinId,@bindingMappedinId);
            SELECT MappedinID,UpdatedAt,LOWER(CONVERT(varchar(64),HASHBYTES('SHA2_256',CONVERT(varbinary(max),StyleJson)),2)) AS RowSha256
            FROM dbo.AreaVisualOverrides WHERE MappedinID IN (@mappedinId,@bindingMappedinId);
            SELECT KioskId,OriginType,OriginMappedinID,FloorId,IsActive,UpdatedAt FROM dbo.KioskDevices
            WHERE OriginMappedinID IN (@mappedinId,@bindingMappedinId);
            SELECT GateNo,AreaListID,MappedinID,IsActive,UpdatedAt FROM dbo.FlightGateNavigationMap
            WHERE AreaListID=@areaId OR MappedinID IN (@mappedinId,@bindingMappedinId);
            SELECT BeltNo,AreaListID,MappedinID,IsActive,UpdatedAt FROM dbo.FlightBeltNavigationMap
            WHERE AreaListID=@areaId OR MappedinID IN (@mappedinId,@bindingMappedinId);
            SELECT CheckInIsland,CounterNo,AreaListID,MappedinID,IsActive,UpdatedAt FROM dbo.FlightCheckInCounterNavigationMap
            WHERE AreaListID=@areaId OR MappedinID IN (@mappedinId,@bindingMappedinId);
            SELECT Model3DID,UUID,FloorId,Revision,IsActive,IsDeleted,DisplayWebsite,UpdatedAt FROM dbo.Models3D
            WHERE FloorId IN (@floorKey,@bindingFloorKey);
            SELECT Id,UUID,FloorId,IsActive,IsDeleted,UpdatedAt FROM dbo.LocationAsset WHERE FloorId IN (@floorKey,@bindingFloorKey);`)).recordsets as sql.IRecordSet<any>[];
        const references=Object.fromEntries(Object.keys(referenceFields).map((name,index)=>[name,sets[index]]));
        return buildImpactReport({place:p,duplicates,conflict:conflicts[0]??null,sourceContentRows,draft:drafts[0]??null,references});
}

type RemapPreviewScope = ReturnType<typeof validateRemapPreviewInput>;

async function compareImpactInTransaction(tx:sql.Transaction,types:typeof import('mssql'),scope:RemapPreviewScope) {
    const source=await readImpactInTransaction(tx,types,scope);
    if(source.evidenceSha256!==scope.expectedEvidenceSha256)
        throw new PlaceReadError(409,'STALE_IMPACT_EVIDENCE','The source impact report has changed. Reload it before comparing.');
    const target=await readImpactInTransaction(tx,types,{sourceKey:scope.sourceKey,placeId:scope.targetId});
    const blockers=[...new Map([...source.blockers,...target.blockers].map(blocker=>[blocker.code,blocker])).values(),
        {code:'TARGET_ALREADY_BOUND',detail:'The reference Place already owns a registered binding in this source.'}];
    const preview={
        mode:'staging-remap-preview-read-only',
        readOnly:true,
        applyAllowed:false,
        geometrySwitchAllowed:false,
        publicRuntimeAllowed:false,
        geometryOverlayAvailable:false,
        source,
        target,
        blockers
    };
    return {...preview,previewSha256:hashJson(preview)};
}

export async function readRemapPreview(pool:sql.ConnectionPool,types:typeof import('mssql'),placeId:unknown,
    query:unknown,options:{enabled:boolean}={enabled:false}) {
    if(options.enabled!==true) throw new PlaceReadError(503,'WP07_DISABLED','WP07 staging impact reads are disabled.');
    const scope=validateRemapPreviewInput(placeId,query);
    return stagingTransaction(pool,types,true,tx=>compareImpactInTransaction(tx,types,scope));
}

export function registerPlaceImpactRoutes(app:Application,deps:{requireAdmin:RequestHandler;
    getDbConnection:()=>Promise<sql.ConnectionPool|null>;sql:typeof import('mssql');enabled:()=>boolean}) {
    function registerRead<Scope>(path:string,validate:(placeId:unknown,query:unknown)=>Scope,
        read:(tx:sql.Transaction,types:typeof import('mssql'),scope:Scope)=>Promise<unknown>) {
        app.get(path,deps.requireAdmin,async(req,res)=>{
            res.setHeader('Cache-Control','no-store');
            try {
                if(!deps.enabled()) throw new PlaceReadError(503,'WP07_DISABLED','WP07 staging impact reads are disabled.');
                const scope=validate(req.params.placeId,req.query);
                const pool=await deps.getDbConnection();
                if(!pool) throw new PlaceReadError(503,'DATABASE_UNAVAILABLE','Staging database is unavailable.');
                res.json(await stagingTransaction(pool,deps.sql,true,tx=>read(tx,deps.sql,scope)));
            } catch(error) {
                if(error instanceof PlaceReadError||error instanceof ReleaseError)
                    return void res.status(error.status).json({code:error.code,error:error.message});
                return void res.status(500).json({code:'IMPACT_READ_FAILED',error:'Unable to read staging impact evidence.'});
            }
        });
    }
    registerRead('/api/admin/places/:placeId/impact',validateImpactInput,readImpactInTransaction);
    registerRead('/api/admin/places/:placeId/remap-preview',validateRemapPreviewInput,compareImpactInTransaction);
}
