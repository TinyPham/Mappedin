import type sql from 'mssql';
import {ReleaseError,type Snapshot} from './manifest';
import {PLACE_CONTENT_LIMITS,hashPlaceContent,projectPlaceContent} from '../places/placeContentModel';
import {readPlaceProfileRegistry} from '../places/placeProfileRegistry';
import {placeProfileCompleteness,validateExtendedContent,type ExtendedContent,type PlaceProfileRegistry} from '../places/placeProfileRegistryModel';

export type PlaceContentOverrideRow={SourceArtifactId:string;PlaceId:string;Revision:number;BaseContentHash:string;OverridesJson:string;ExtendedJson?:string};

export function assertProfileSnapshotComplete(snapshot:Snapshot,registry:PlaceProfileRegistry,
    profiles:readonly {placeId:string;extended:ExtendedContent}[]):void {
    if(!registry.fields.some(field=>field.required)) return;
    const byPlace=new Map(profiles.map(row=>[row.placeId.toLowerCase(),row.extended]));
    const empty:ExtendedContent={locales:{},custom:{}};
    for(const place of snapshot.places) {
        // Only custom fields are required. Legacy and extra locale text can be sparse.
        const {missing}=placeProfileCompleteness({},byPlace.get(place.PlaceId.toLowerCase())??empty,registry);
        if(missing.length) throw new ReleaseError(409,'PROFILE_REQUIRED_DATA_MISSING',
            `Place ${place.PlaceId} is missing required profile values: ${missing.join(', ')}.`);
    }
}

// Called inside the WP05 SERIALIZABLE transaction, after the site application
// lock. WP06 writers take that same lock before reading or writing content.
export async function readPlaceContentOverrides(tx:sql.Transaction):Promise<PlaceContentOverrideRow[]> {
    try {
        const ready=(await tx.request().query(`SELECT
            CASE WHEN OBJECT_ID(N'dbo.PortalPlaceContentOverrides',N'U') IS NOT NULL THEN 1 ELSE 0 END AS OverridesReady,
            CASE WHEN OBJECT_ID(N'dbo.PortalPlaceContentAudit',N'U') IS NOT NULL THEN 1 ELSE 0 END AS AuditReady,
            CASE WHEN COL_LENGTH(N'dbo.PortalPlaceContentOverrides',N'ExtendedJson') IS NOT NULL THEN 1 ELSE 0 END AS ExtendedReady`)).recordset[0];
        if(ready?.OverridesReady!==1||ready?.AuditReady!==1)
            throw new ReleaseError(503,'CONTENT_SCHEMA_NOT_READY','WP06 content tables are required before capturing release content.');
        return (await tx.request().query(`SELECT SourceArtifactId,PlaceId,Revision,BaseContentHash,OverridesJson${ready.ExtendedReady===1?',ExtendedJson':''}
            FROM dbo.PortalPlaceContentOverrides ORDER BY SourceArtifactId,PlaceId`)).recordset;
    } catch(error) {
        if(error instanceof ReleaseError) throw error;
        throw new ReleaseError(503,'CONTENT_CAPTURE_UNAVAILABLE','Unable to read WP06 content. No release content was captured.');
    }
}

export async function attachPlaceProfileSnapshot(tx:sql.Transaction,types:typeof import('mssql')|undefined,
    effective:Snapshot,heads:PlaceContentOverrideRow[]):Promise<Snapshot> {
    const status=(await tx.request().query(`SELECT
        CASE WHEN OBJECT_ID(N'dbo.PortalPlaceProfileRegistry',N'U') IS NOT NULL THEN 1 ELSE 0 END AS ProfileRegistryReady,
        CASE WHEN OBJECT_ID(N'dbo.PortalPlaceProfileRegistryAudit',N'U') IS NOT NULL THEN 1 ELSE 0 END AS ProfileAuditReady,
        CASE WHEN COL_LENGTH(N'dbo.PortalPlaceContentOverrides',N'ExtendedJson') IS NOT NULL THEN 1 ELSE 0 END AS ProfileExtendedReady`)).recordset[0];
    const ready=[status?.ProfileRegistryReady,status?.ProfileAuditReady,status?.ProfileExtendedReady];
    if(!ready.some(value=>value===1))return effective; // Historical schema 1 capture before additive migration.
    if(!ready.every(value=>value===1)||!types)
        throw new ReleaseError(503,'PROFILE_SCHEMA_NOT_READY','Profile registry migration must be complete before release capture.');
    const {registry,registryRevision}=await readPlaceProfileRegistry(tx,types);
    const places=heads.map(head=>{
        let extended;
        try {extended=validateExtendedContent(JSON.parse(head.ExtendedJson??'{"locales":{},"custom":{}}'),registry);}
        catch {throw new ReleaseError(409,'INVALID_PROFILE_SNAPSHOT','Extended Place content is invalid for the current registry.');}
        return {placeId:head.PlaceId.toLowerCase(),revision:head.Revision,extended};
    }).sort((a,b)=>a.placeId.localeCompare(b.placeId));
    return {...effective,placeProfiles:{schemaVersion:1,registryRevision,registry,places}};
}

export function applyPlaceContentOverrides(raw:Snapshot,rows:PlaceContentOverrideRow[]):Snapshot {
    const fail=():never=>{throw new ReleaseError(409,'INVALID_CONTENT_OVERRIDE','WP06 content contains an invalid or ambiguous override.');};
    const key=(value:unknown)=>typeof value==='string'?value.toLowerCase():'';
    const source=key(raw.source[0]?.SourceArtifactId);
    const effective:Snapshot=JSON.parse(JSON.stringify(raw));
    const places=new Map(effective.places.map(place=>[key(place.PlaceId),place]));
    const seen=new Set<string>();
    for(const row of rows) {
        const id=key(row.PlaceId),place=places.get(id);
        if(!place||!source||key(row.SourceArtifactId)!==source||seen.has(id)||
            !Number.isSafeInteger(row.Revision)||row.Revision<1) fail();
        seen.add(id);
        const information=effective.information.filter(info=>info.AreaListID===place.LegacyAreaListID);
        if(information.length>1) fail();
        let patch:Record<string,string|null>;
        try {patch=JSON.parse(row.OverridesJson);} catch {fail();}
        if(!patch||typeof patch!=='object'||Array.isArray(patch)) fail();
        for(const [field,value] of Object.entries(patch)) {
            if(!Object.prototype.hasOwnProperty.call(PLACE_CONTENT_LIMITS,field)||
                (value!==null&&(typeof value!=='string'||value.length>PLACE_CONTENT_LIMITS[field]))) fail();
        }
        // Hash ONLY live legacy source text, never a previous effective patch.
        const base=projectPlaceContent({...place,...information[0]});
        if(row.BaseContentHash!==hashPlaceContent(base))
            throw new ReleaseError(409,'SOURCE_CONTENT_DRIFT','Source text changed since the WP06 edit. Review the draft before capturing a release.');
        let info=information[0];
        for(const [field,value] of Object.entries(patch)) {
            if(['VN','EN','ZH','JA','KO'].includes(field)) place[field]=value;
            else {
                if(!info) {
                    info={InformationID:null,AreaListID:place.LegacyAreaListID};
                    for(const name of Object.keys(PLACE_CONTENT_LIMITS))
                        if(!['VN','EN','ZH','JA','KO'].includes(name)) info[name]=null;
                    effective.information.push(info);
                }
                info[field]=value;
            }
        }
    }
    return effective;
}
