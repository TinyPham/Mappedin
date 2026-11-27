import type {Release} from '../releases/manifest';
import {PlaceReadError, validateSourceScope} from '../places/placeRepository';

type ReleaseReviewInput = {sourceKey:string; expectedManifestSha256:string};

export function validateLegacyLinkQuery(query:unknown) {
    const allowed = ['sourceKey','expectedManifestSha256','mappedinId'];
    if (!query || typeof query !== 'object' || Array.isArray(query) ||
        Object.keys(query).some(key => !allowed.includes(key))) {
        throw new PlaceReadError(400,'INVALID_LEGACY_LINK_QUERY','Provide a source, a manifest hash and a Mappedin ID.');
    }
    const {sourceKey, expectedManifestSha256, mappedinId} = query as Record<string,unknown>;
    const validatedSource = validateSourceScope(sourceKey);
    if (typeof expectedManifestSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedManifestSha256)) {
        throw new PlaceReadError(400,'INVALID_RELEASE_HASH','A reviewed manifest hash is required.');
    }
    if (typeof mappedinId !== 'string' || !mappedinId.trim() || mappedinId.length > 100 ||
        /[\u0000-\u001f\u007f]/.test(mappedinId)) {
        throw new PlaceReadError(400,'INVALID_MAPPEDIN_ID','A valid legacy Mappedin ID is required.');
    }
    return {sourceKey:validatedSource,expectedManifestSha256:expectedManifestSha256.toLowerCase(),mappedinId};
}

export function assertReleaseReviewContext(release:Release, input:ReleaseReviewInput) {
    if (release.manifestSha256 !== input.expectedManifestSha256) {
        throw new PlaceReadError(409,'STALE_RELEASE_MANIFEST','Reload the selected release before reviewing its Places.');
    }
    if (release.manifest.mapArtifact.sourceKey !== input.sourceKey) {
        throw new PlaceReadError(409,'RELEASE_SOURCE_MISMATCH','The selected release uses a different source.');
    }
}

export function buildLegacyLinkReview(release:Release, input:ReturnType<typeof validateLegacyLinkQuery>) {
    assertReleaseReviewContext(release,input);
    const {snapshot,manifest}=release;
    const sourceArtifactId=manifest.mapArtifact.id.toLowerCase();
    const places=new Map(snapshot.places.map(place=>[place.PlaceId.toLowerCase(),place]));
    const floorKeys=new Map(snapshot.floors.registry.map(floor=>[floor.FloorId.toLowerCase(),floor.LegacyFloorKey]));
    const candidates=snapshot.bindings.geometry
        // Source identifiers are opaque, so compare their saved values exactly.
        .filter(binding=>binding.SourceArtifactId.toLowerCase()===sourceArtifactId &&
            binding.IsCurrent && binding.ReleaseState==='published' && binding.SourceMappedinID===input.mappedinId)
        .map(binding=>{
            const placeId=binding.PlaceId.toLowerCase();
            const place=places.get(placeId);
            if (!place) throw new PlaceReadError(409,'MISSING_RELEASE_PLACE','A binding references a Place missing from this release.');
            return {
                placeId,
                name:place.VN || place.Name || null,
                identityKind:place.IdentityKind,
                lifecycle:place.Lifecycle,
                floorKey:floorKeys.get(binding.FloorId?.toLowerCase()) ?? null,
                areaListId:place.LegacyAreaListID
            };
        })
        .sort((a,b)=>a.placeId.localeCompare(b.placeId));
    const status=candidates.length===0?'missing':candidates.length===1?'unique':'ambiguous';
    return {
        mode:'staging-legacy-link-review',
        releaseId:release.releaseId,
        manifestSha256:release.manifestSha256,
        sourceKey:input.sourceKey,
        mappedinId:input.mappedinId,
        status,
        candidates,
        readOnly:true,
        navigationAllowed:false
    };
}
