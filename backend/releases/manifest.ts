import {createHash} from 'node:crypto';

export class ReleaseError extends Error {
    constructor(public status: number, public code: string, message: string) {super(message);}
}
export const MODE = 'staging-content-only';
export const CAPABILITY = 'staging-content-reader-v1';
export const PROFILE_CAPABILITY = 'staging-content-reader-v2';
export function hashJson(value: unknown): string {
    function canonical(input: any): string {
        if (input === null || typeof input !== 'object') return JSON.stringify(input);
        if (Array.isArray(input)) return '[' + input.map(canonical).join(',') + ']';
        return '{' + Object.keys(input).sort().map(key => JSON.stringify(key) + ':' + canonical(input[key])).join(',') + '}';
    }
    return createHash('sha256').update(canonical(value)).digest('hex');
}
export function uuid(value: unknown): string {
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))
        throw new ReleaseError(400,'INVALID_ID','A UUID is required.');
    return value.toLowerCase();
}
export function text(value: unknown, max: number, name: string): string {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
        throw new ReleaseError(400,'INVALID_INPUT',`Invalid ${name}.`);
    return value.trim();
}
export function exactKeys(value: any, keys: string[]) {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key=>!keys.includes(key)))
        throw new ReleaseError(400,'INVALID_INPUT','Unsupported request fields.');
}
export function validateScope(value: any) {
    if (value?.siteId !== 'default' || !['staging','internal-test'].includes(value?.channelId))
        throw new ReleaseError(400,'STAGING_SCOPE_REQUIRED','Explicit siteId=default and staging/internal-test channel are required.');
    return {siteId: 'default', channelId: value.channelId as string};
}
export function validateActivation(value: any) {
    exactKeys(value,['siteId','channelId','expectedRevision','expectedActiveReleaseId','idempotencyKey','reason']);
    const scope = validateScope(value);
    if (!Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 0 || value.expectedRevision >= 2147483647)
        throw new ReleaseError(400,'EXPECTED_REVISION_REQUIRED','An integer expectedRevision is required.');
    const active = value.expectedActiveReleaseId === null ? null : uuid(value.expectedActiveReleaseId);
    return {...scope,expectedRevision:value.expectedRevision,expectedActiveReleaseId:active,
        idempotencyKey:uuid(value.idempotencyKey),reason:text(value.reason,1000,'reason')};
}
export type Snapshot = {
    source: any[]; places: any[]; information: any[];
    taxonomy: {categories:any[];subcategories:any[];assignments:any[]};
    floors: {registry:any[];translations:any[]};
    bindings: {geometry:any[];floors:any[];occupancy:any[]};
    aliases: any[]; operations: any[]; providerGenerations: any[];
    placeProfiles?: {schemaVersion:number;registryRevision:number;registry:any;
        places:{placeId:string;revision:number;extended:{locales:Record<string,any>;custom:Record<string,any>}}[]};
};
export type Release = ReturnType<typeof buildRelease>;
export function assertSnapshotCoherent(snapshot:Snapshot) {
    const fail=()=>{throw new ReleaseError(409,'INCOHERENT_SOURCE',
        'Current stable bindings disagree with authoritative source identities/floors. No remap or floor assignment was performed.');};
    const key=(value:any)=>typeof value==='string'?value.toLowerCase():value;
    const source=key(snapshot.source[0]?.SourceArtifactId);
    const floors=new Map(snapshot.floors.registry.map(floor=>[key(floor.FloorId),floor]));
    const bindings=new Map<string,any>();
    for(const binding of snapshot.bindings.geometry) {
        if(bindings.has(key(binding.PlaceId))||key(binding.SourceArtifactId)!==source||!binding.IsCurrent||binding.ReleaseState!=='published') fail();
        bindings.set(key(binding.PlaceId),binding);
    }
    if(bindings.size!==snapshot.places.length) fail();
    const floorBindings=new Map<string,any>();
    for(const binding of snapshot.bindings.floors) {
        const floor=floors.get(key(binding.FloorId));
        if(!floor||floorBindings.has(key(binding.FloorId))||binding.SourceFloorKey!==floor.LegacyFloorKey||
            key(binding.SourceArtifactId)!==source||binding.ReleaseState!=='published') fail();
        floorBindings.set(key(binding.FloorId),binding);
    }
    for(const place of snapshot.places) {
        const binding=bindings.get(key(place.PlaceId)),floor=place.FloorID?.trim()||null;
        if(!binding||binding.SourceAreaListID!==place.LegacyAreaListID||
            (binding.SourceMappedinID??null)!==(place.MappedinID??null)) fail();
        if(floor===null) {if(binding.FloorId!==null) fail();}
        else if(!binding.FloorId||floors.get(key(binding.FloorId))?.LegacyFloorKey!==floor||!floorBindings.has(key(binding.FloorId))) fail();
    }
}
export function sourceAuthority(snapshot: Snapshot) {
    // A content-only rollback cannot switch source/identity/taxonomy/floors/provider generation.
    return hashJson({source:snapshot.source,bindings:snapshot.bindings,floors:snapshot.floors,
        taxonomy:snapshot.taxonomy,identities:snapshot.places.map(p=>({PlaceId:p.PlaceId,
            LegacyAreaListID:p.LegacyAreaListID,MappedinID:p.MappedinID ?? null,FloorID:p.FloorID,
            IdentityKind:p.IdentityKind,Lifecycle:p.Lifecycle})),aliases:snapshot.aliases,
        providerGenerations:snapshot.providerGenerations});
}
export type Wp08CandidateMarker = {baseReleaseId:string;baseManifestSha256:string;historyRevision:number} & (
    {operation:'apply';appliedReleaseId?:never} | {operation:'rollback';appliedReleaseId:string}
);

function validateWp08Candidate(marker:Wp08CandidateMarker,releaseId:string,restoredFromReleaseId:string|null) {
    const fail=():never=>{throw new ReleaseError(409,'INVALID_WP08_CANDIDATE','Invalid WP08 candidate provenance.');};
    if(!marker || typeof marker!=='object' || Array.isArray(marker)
        || marker.operation!=='apply'&&marker.operation!=='rollback'
        || Object.keys(marker).length!==(marker.operation==='rollback'?5:4)
        || typeof marker.baseManifestSha256!=='string'||!/^[a-f0-9]{64}$/.test(marker.baseManifestSha256)
        || !Number.isSafeInteger(marker.historyRevision)||marker.historyRevision<1||marker.historyRevision>100) fail();
    function checkId(value:string) {
        let normalized:string;
        try {normalized=uuid(value);} catch {fail();}
        if(normalized!==value||normalized===releaseId) fail();
        return normalized;
    }
    const baseReleaseId=checkId(marker.baseReleaseId);
    if(marker.operation==='apply') {
        if(restoredFromReleaseId!==null||Object.prototype.hasOwnProperty.call(marker,'appliedReleaseId')) fail();
    } else {
        if(restoredFromReleaseId!==baseReleaseId||checkId(marker.appliedReleaseId)===baseReleaseId) fail();
    }
    return {...marker};
}

export function buildRelease(input: {releaseId:string;siteId:string;label:string;createdAt:string;
    createdBy:string;restoredFromReleaseId:string|null;snapshot:Snapshot;wp08Candidate?:Wp08CandidateMarker}) {
    const snapshot: Snapshot = JSON.parse(JSON.stringify(input.snapshot));
    if (snapshot.source.length !== 1 || snapshot.source[0].SourceKey !== 'legacy-import:v1' ||
        !snapshot.source[0].IsPublished || snapshot.providerGenerations.length || snapshot.aliases.length)
        throw new ReleaseError(409,'UNSUPPORTED_SOURCE','This staging reader supports the unchanged legacy source only.');
    assertSnapshotCoherent(snapshot);
    const profiles=snapshot.placeProfiles;
    if(profiles!==undefined) {
        const object=(v:any)=>v!==null&&typeof v==='object'&&!Array.isArray(v);
        const known=new Set(snapshot.places.map(p=>String(p.PlaceId).toLowerCase())),seen=new Set<string>();
        if(!object(profiles)||profiles.schemaVersion!==1||!Number.isSafeInteger(profiles.registryRevision)||profiles.registryRevision<1
            ||!object(profiles.registry)||!Array.isArray(profiles.registry.locales)||!Array.isArray(profiles.registry.fields)
            ||!Array.isArray(profiles.places)) throw new ReleaseError(409,'INVALID_PROFILE_SNAPSHOT','Invalid profile registry snapshot.');
        for(const row of profiles.places) {
            const id=typeof row?.placeId==='string'?row.placeId.toLowerCase():'';
            if(!known.has(id)||seen.has(id)||!Number.isSafeInteger(row.revision)||row.revision<1||!object(row.extended)
                ||!object(row.extended.locales)||!object(row.extended.custom))
                throw new ReleaseError(409,'INVALID_PROFILE_SNAPSHOT','Invalid profile Place reference.');
            seen.add(id);
        }
    }
    const manifest = {
        releaseId:input.releaseId,siteId:input.siteId,manifestSchemaVersion:profiles?2:1,mode:MODE,
        clientCapabilitySet:profiles?PROFILE_CAPABILITY:CAPABILITY,geometryReady:false,
        label:input.label,createdAt:input.createdAt,createdBy:input.createdBy,restoredFromReleaseId:input.restoredFromReleaseId,
        ...(input.wp08Candidate===undefined?{}:{wp08Candidate:validateWp08Candidate(
            input.wp08Candidate,input.releaseId,input.restoredFromReleaseId)}),
        mapArtifact:{id:snapshot.source[0].SourceArtifactId,sourceKey:'legacy-import:v1',kind:'legacy-reference',
            sha256:hashJson(snapshot.source),geometrySwitchAllowed:false},
        contentVersion:hashJson({places:snapshot.places,information:snapshot.information,...(profiles?{placeProfiles:profiles}:{})}),
        ...(profiles?{profileVersion:hashJson(profiles)}:{}),
        taxonomyVersion:hashJson(snapshot.taxonomy),floorRegistryVersion:hashJson(snapshot.floors),
        bindingSetVersion:hashJson(snapshot.bindings),aliasVersion:hashJson(snapshot.aliases),
        operationsVersion:hashJson(snapshot.operations),providerGenerationReferences:snapshot.providerGenerations,
        sourceAuthorityEpoch:sourceAuthority(snapshot),snapshotSha256:hashJson(snapshot),
        assetManifestVersion:hashJson([]),readiness:{snapshot:true,externalAssets:'excluded',
            geometry:'blocked-wp04',publicRuntime:false,provider:'legacy-external-no-cutover'}
    };
    return {releaseId:input.releaseId,siteId:input.siteId,label:input.label,createdAt:input.createdAt,
        createdBy:input.createdBy,restoredFromReleaseId:input.restoredFromReleaseId,
        manifest,manifestSha256:hashJson(manifest),snapshot,
        counts:{places:snapshot.places.length,floors:snapshot.floors.registry.length,categories:snapshot.taxonomy.categories.length}};
}
export function verifyRelease(row: Release): Release {
    const rebuilt = buildRelease({...row,wp08Candidate:row.manifest.wp08Candidate});
    if (row.manifestSha256 !== hashJson(row.manifest) || row.manifestSha256 !== rebuilt.manifestSha256)
        throw new ReleaseError(409,'RELEASE_INTEGRITY','Release integrity validation failed.');
    return rebuilt;
}
