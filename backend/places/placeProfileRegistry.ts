import type sql from 'mssql';
import {PlaceContentError} from './placeContentModel';
import {validateProfileRegistry,validateExtendedContent,assertRegistryCompatible,PLACE_PROFILE_CAPABILITIES,
    isProfileObject,type PlaceProfileRegistry} from './placeProfileRegistryModel';

export type PlaceProfileRegistryRead={registry:PlaceProfileRegistry;registryRevision:number;capabilities:typeof PLACE_PROFILE_CAPABILITIES};
// Caller owns the guarded SERIALIZABLE transaction and WP05 site lock.
export async function readPlaceProfileRegistry(tx:sql.Transaction,types:typeof import('mssql')):Promise<PlaceProfileRegistryRead> {
    const ready=(await tx.request().query(`SELECT CASE WHEN OBJECT_ID(N'dbo.PortalPlaceProfileRegistry',N'U') IS NOT NULL
        AND OBJECT_ID(N'dbo.PortalPlaceProfileRegistryAudit',N'U') IS NOT NULL
        AND COL_LENGTH(N'dbo.PortalPlaceContentOverrides',N'ExtendedJson') IS NOT NULL
        THEN 1 ELSE 0 END AS ready`)).recordset[0];
    if(!ready?.ready)throw new PlaceContentError(503,'PROFILE_SCHEMA_NOT_READY','WP06 profile registry migration is required.');
    const row=(await tx.request().query(`SELECT Revision,RegistryJson FROM dbo.PortalPlaceProfileRegistry WITH (UPDLOCK,HOLDLOCK)
        WHERE RegistryKey=N'place-profile'`)).recordset[0];
    if(!row)throw new PlaceContentError(503,'PROFILE_SCHEMA_NOT_READY','Profile registry is not seeded.');
    try {
        if(!Number.isInteger(row.Revision)||row.Revision<1)throw Error('Invalid registry revision');
        return {registry:validateProfileRegistry(JSON.parse(row.RegistryJson)),registryRevision:row.Revision,capabilities:PLACE_PROFILE_CAPABILITIES};
    }catch{throw new PlaceContentError(409,'INVALID_PROFILE_REGISTRY_STATE','Persisted profile registry is invalid.');}
}
export function validateProfileRegistryPut(body:unknown) {
    if(!isProfileObject(body)||Object.keys(body).some(k=>!['expectedRegistryRevision','registry'].includes(k))||
        !Number.isInteger(body.expectedRegistryRevision)||body.expectedRegistryRevision<1||body.expectedRegistryRevision>=2147483647)
        throw new PlaceContentError(400,'INVALID_REGISTRY_PRECONDITION','expectedRegistryRevision and a full registry document are required.');
    return {expectedRegistryRevision:body.expectedRegistryRevision as number,registry:validateProfileRegistry(body.registry)};
}
export async function putPlaceProfileRegistry(tx:sql.Transaction,types:typeof import('mssql'),body:unknown,actor:string):Promise<PlaceProfileRegistryRead> {
    const change=validateProfileRegistryPut(body),current=await readPlaceProfileRegistry(tx,types);
    if(typeof actor!=='string'||!actor.trim()||actor.length>200)throw new PlaceContentError(403,'CONTENT_ACTOR_REQUIRED','A verified actor is required.');
    if(current.registryRevision!==change.expectedRegistryRevision)
        throw new PlaceContentError(409,'REGISTRY_REVISION_CONFLICT','Registry changed. Reload before saving.');
    const heads=(await tx.request().query('SELECT ExtendedJson FROM dbo.PortalPlaceContentOverrides')).recordset;
    let stored;
    try{stored=heads.map(h=>validateExtendedContent(JSON.parse(h.ExtendedJson),current.registry));}
    catch{throw new PlaceContentError(409,'INVALID_CONTENT_STATE','An existing extended content head is invalid.');}
    assertRegistryCompatible(current.registry,change.registry,stored);
    const revision=current.registryRevision+1;
    const updated=await tx.request().input('expected',types.Int,current.registryRevision).input('revision',types.Int,revision)
        .input('json',types.NVarChar(types.MAX),JSON.stringify(change.registry)).input('actor',types.NVarChar(200),actor).query(`
        UPDATE dbo.PortalPlaceProfileRegistry SET Revision=@revision,RegistryJson=@json,UpdatedBy=@actor,UpdatedAt=SYSUTCDATETIME()
        WHERE RegistryKey=N'place-profile' AND Revision=@expected;
        SELECT @@ROWCOUNT AS affected;`);
    if(updated.recordset[0]?.affected!==1)throw new PlaceContentError(409,'REGISTRY_REVISION_CONFLICT','Registry changed before save.');
    await tx.request().input('revision',types.Int,revision).input('before',types.NVarChar(types.MAX),JSON.stringify(current.registry))
        .input('after',types.NVarChar(types.MAX),JSON.stringify(change.registry)).input('actor',types.NVarChar(200),actor).query(`
        INSERT dbo.PortalPlaceProfileRegistryAudit(Revision,BeforeRegistryJson,AfterRegistryJson,Actor)
        VALUES(@revision,@before,@after,@actor);`);
    return {registry:change.registry,registryRevision:revision,capabilities:PLACE_PROFILE_CAPABILITIES};
}
