import {validateSourceScope,PlaceReadError} from './placeRepository';
import {projectPlaceContent,hashPlaceContent,validateContentChanges,applyContentChanges} from './placeContentModel';
import {validateExtendedContent,placeProfileCompleteness} from './placeProfileRegistryModel';
import type sql from 'mssql';
import type {Application,RequestHandler} from 'express';
import {stagingTransaction} from '../releases/manifestRepository';
import {readPlaceProfileRegistry} from './placeProfileRegistry';
import {PlaceContentError} from './placeContentModel';

export function profileReportFilters(query:Record<string,unknown>) {
    const sourceKey=validateSourceScope(query.sourceKey);
    if(Object.keys(query).some(key=>!['sourceKey','state','page','pageSize','q'].includes(key)))
        throw new PlaceReadError(400,'INVALID_REPORT_FILTER','Unsupported report filter.');
    const state=query.state??'all',q=query.q??'';
    if(!['all','draft','incomplete','conflict'].includes(state as string)||typeof q!=='string'||q.length>200)
        throw new PlaceReadError(400,'INVALID_REPORT_FILTER','Invalid completeness report filter.');
    const integer=(key:string,fallback:number,max:number)=>{
        if(query[key]===undefined)return fallback;
        if(typeof query[key]!=='string'||!(/^[1-9]\d*$/).test(query[key] as string)||Number(query[key])>max)
            throw new PlaceReadError(400,'INVALID_REPORT_FILTER','Invalid report page.');
        return Number(query[key]);
    };
    return {sourceKey,state,q:q.trim().toLowerCase(),page:integer('page',1,1000000),pageSize:integer('pageSize',25,100)};
}

/** An invalid/ambiguous row appears as a conflict, never a guessed effective Place. */
export function buildPlaceProfileReport(rows:any[],registry:any,registryRevision:number,query:Record<string,unknown>) {
    const filters=profileReportFilters(query),groups=new Map<string,any[]>();
    for(const row of rows) {
        const id=String(row.PlaceId).toLowerCase();groups.set(id,[...(groups.get(id)??[]),row]);
    }
    const items=[...groups.entries()].map(([placeId,matches])=>{
        const row=matches[0],hasDraft=Number(row.Revision)>0;
        const identity={placeId,name:row.VN||row.EN||null,revision:row.Revision??0,hasDraft};
        try {
            if(matches.length!==1)throw new PlaceReadError(409,'AMBIGUOUS_INFORMATION','Multiple source rows');
            const source=projectPlaceContent(row);
            if(hasDraft&&row.BaseContentHash!==hashPlaceContent(source))
                throw new PlaceReadError(409,'SOURCE_CONTENT_DRIFT','Source changed');
            const raw=hasDraft?JSON.parse(row.OverridesJson):{};
            const overrides=Object.keys(raw).length?validateContentChanges(raw):{};
            const extended=validateExtendedContent(hasDraft?JSON.parse(row.ExtendedJson??'{"locales":{},"custom":{}}'):
                {locales:{},custom:{}},registry);
            const effective=applyContentChanges(source,overrides),completeness=placeProfileCompleteness(effective,extended,registry);
            return {...identity,name:effective.VN||effective.EN||null,status:completeness.missing.length?'incomplete':'complete',completeness};
        } catch(error:any) {return {...identity,status:'conflict',code:error.code??'INVALID_CONTENT_STATE',completeness:null};}
    }).filter(item=>(filters.state==='all'||(filters.state==='draft'?item.hasDraft:item.status===filters.state))
        &&(!filters.q||`${item.placeId} ${item.name??''}`.toLowerCase().includes(filters.q)))
      .sort((a,b)=>a.placeId.localeCompare(b.placeId));
    return {sourceKey:filters.sourceKey,registryRevision,page:filters.page,pageSize:filters.pageSize,total:items.length,
        items:items.slice((filters.page-1)*filters.pageSize,filters.page*filters.pageSize),readOnly:true};
}

export async function readPlaceProfileReport(pool:sql.ConnectionPool,types:typeof import('mssql'),query:Record<string,unknown>,enabled:boolean) {
    const filters=profileReportFilters(query);
    return stagingTransaction(pool,types,enabled,async tx=>{
        const registry=await readPlaceProfileRegistry(tx,types);
        const rows=(await tx.request().input('sourceKey',types.NVarChar(150),filters.sourceKey).query(`
            SELECT p.PlaceId,a.VN,a.EN,a.ZH,a.JA,a.KO,
                i.InformationVI,i.InformationEN,i.InformationZH,i.InformationJA,i.InformationKO,
                i.LocationDetail_VN,i.LocationDetail_EN,i.LocationDetail_ZH,i.LocationDetail_JA,i.LocationDetail_KO,
                i.Phone,i.OpeningHours,o.Revision,o.BaseContentHash,o.OverridesJson,o.ExtendedJson
            FROM dbo.PortalPlaceRegistry p
            JOIN dbo.PortalGeometryBindingVersions g ON g.PlaceId=p.PlaceId AND g.IsCurrent=1
                AND g.VersionNo=1 AND g.ReleaseState=N'published'
            JOIN dbo.PortalSourceArtifacts s ON s.SourceArtifactId=g.SourceArtifactId AND s.SourceKey=@sourceKey AND s.IsPublished=1
            JOIN dbo.AreaList a ON a.AreaListID=p.LegacyAreaListID
            LEFT JOIN dbo.AreaInformation i ON i.AreaListID=a.AreaListID
            LEFT JOIN dbo.PortalPlaceContentOverrides o ON o.PlaceId=p.PlaceId AND o.SourceArtifactId=s.SourceArtifactId
            ORDER BY p.PlaceId`)).recordset;
        return buildPlaceProfileReport(rows,registry.registry,registry.registryRevision,query);
    });
}

export function registerPlaceProfileReportRoutes(app:Application,deps:{requireAdmin:RequestHandler;
    getDbConnection:()=>Promise<sql.ConnectionPool|null>;sql:typeof import('mssql');enabled:()=>boolean}) {
    app.get('/api/admin/place-profiles/report',deps.requireAdmin,async(req,res)=>{
        res.setHeader('Cache-Control','no-store');
        try {
            if((req as any).admin?.role!=='admin')return void res.status(403).json({code:'CONTENT_PERMISSION_DENIED',error:'Admin required.'});
            if(!deps.enabled())return void res.status(503).json({code:'WP06_DISABLED',error:'Staging profiles disabled.'});
            profileReportFilters(req.query);
            const pool=await deps.getDbConnection();
            if(!pool)return void res.status(503).json({code:'DATABASE_UNAVAILABLE',error:'Staging database unavailable.'});
            res.json(await readPlaceProfileReport(pool,deps.sql,req.query,true));
        }catch(error:any){
            const known=error instanceof PlaceReadError||error instanceof PlaceContentError||Number.isInteger(error.status)&&error.status>=400&&error.status<=503;
            res.status(known?error.status:500).json({code:known?error.code:'PROFILE_REPORT_FAILED',error:known?error.message:'Unable to read profile report.'});
        }
    });
}
