type StoredTransform = {
    scaleX: number | null;
    scaleY: number | null;
    scaleZ: number | null;
    rotationX: number | null;
    rotationY: number | null;
    rotationZ: number | null;
};

export type CatalogRow = StoredTransform & {
    id: number;
    name: string;
    fileName: string;
    thumbnail: string | null;
    active: boolean | null;
};

export type InstanceRow = StoredTransform & {
    uuid: string;
    name: string | null;
    modelUrl: string;
    active: boolean;
    displayWebsite: boolean;
    floorId: string | null;
    latitude: number | null;
    longitude: number | null;
    elevation: number | null;
};

type MatchStatus = 'matched' | 'ambiguous' | 'unmatched' | 'unsupported';
type Reference = { path: string; format: 'glb' | 'gltf' | 'legacy-car-json' };
type FloorImpact = { floorId: string | null; instanceCount: number; displayWebsiteCount: number };
type Impact = {
    matchedInstanceCount: number;
    ambiguousInstanceCount: number;
    displayWebsiteCount: number;
    floors: Map<string | null, FloorImpact>;
};

// References are path labels under the known legacy mount. Keep exact case and the
// full relative path. Raw URLs, traversal, and version qualifiers have no identity here.
function localPath(value: string | null, mount: string): string | null {
    if (!value) return null;
    const relative = value.replace(new RegExp('^(?:\\./|/)?' + mount), '');
    const segments: string[] = [];
    for (const part of relative.split('/')) {
        let segment: string;
        try {
            segment = decodeURIComponent(part);
        } catch {
            return null;
        }
        if (!/^[\p{L}\p{N}][\p{L}\p{N}\p{M} _().-]*$/u.test(segment) || /[. ]$/.test(segment)) return null;
        segments.push(segment);
    }
    return segments.join('/');
}

function modelReference(value: string): Reference | null {
    // The legacy map rewrites these loopback URLs to its own Model3D mount.
    const localReference = value?.replace(/^http:\/\/(?:localhost|127\.0\.0\.1):3002(?=\/Model3D\/)/, '');
    const path = localPath(localReference, 'Model3D/');
    if (!path) return null;
    const extension = /\.(glb|gltf)$/i.exec(path)?.[1].toLowerCase();
    if (extension === 'glb' || extension === 'gltf') return { path, format: extension };
    return path === 'car.json' ? { path, format: 'legacy-car-json' } : null;
}

function finite(value: number | null): number | null {
    return Number.isFinite(value) ? value : null;
}

function transform(row: StoredTransform) {
    return {
        scale: [row.scaleX, row.scaleY, row.scaleZ].map(finite),
        rotation: [row.rotationX, row.rotationY, row.rotationZ].map(finite)
    };
}

function readiness(blocked: boolean) {
    return { status: blocked ? 'blocked' as const : 'unverified' as const, publicationReady: false as const };
}

export function buildModelCatalog(catalogRows: CatalogRow[], instanceRows: InstanceRow[]) {
    const templateIdsByPath = new Map<string, number[]>();
    const templatesById = new Map<number, { active: boolean; issues: string[]; impact: Impact }>();
    const templates = catalogRows.map(row => {
        const reference = modelReference(row.fileName);
        const thumbnail = localPath(row.thumbnail, 'Model3D/thumbnail/');
        const thumbnailReference = thumbnail && /\.(?:png|jpe?g|webp|avif)$/i.test(thumbnail) ? thumbnail : null;
        const defaults = transform(row);
        const active = row.active === true;
        const issues: string[] = [];
        if (!row.name.trim()) issues.push('CATALOG_NAME_MISSING');
        if (!reference) issues.push('CATALOG_ASSET_REFERENCE_UNSUPPORTED');
        if (reference?.format === 'legacy-car-json') issues.push('LEGACY_MODEL_FORMAT_REQUIRES_REVIEW');
        if (row.thumbnail && !thumbnailReference) issues.push('CATALOG_THUMBNAIL_REFERENCE_UNSUPPORTED');
        if (defaults.scale.some(value => value === null || value === 0)) issues.push('CATALOG_DEFAULT_SCALE_INVALID');
        if (defaults.rotation.includes(null)) issues.push('CATALOG_DEFAULT_ROTATION_INVALID');
        if (!active) issues.push('CATALOG_ENTRY_INACTIVE');

        const impact: Impact = { matchedInstanceCount: 0, ambiguousInstanceCount: 0, displayWebsiteCount: 0, floors: new Map() };
        templatesById.set(row.id, { active, issues, impact });
        if (reference) {
            const ids = templateIdsByPath.get(reference.path) ?? [];
            ids.push(row.id);
            templateIdsByPath.set(reference.path, ids);
        }
        return {
            id: row.id, name: row.name, active, assetReference: reference?.path ?? null,
            formatHint: reference?.format ?? null, thumbnailReference, defaults, issues
        };
    });

    for (const ids of templateIdsByPath.values()) {
        if (ids.length > 1) {
            for (const id of ids) templatesById.get(id).issues.push('CATALOG_REFERENCE_DUPLICATE');
        }
    }

    const matches: Record<MatchStatus, number> = { matched: 0, ambiguous: 0, unmatched: 0, unsupported: 0 };
    const instances = instanceRows.map(row => {
        const reference = modelReference(row.modelUrl);
        const candidateTemplateIds = templateIdsByPath.get(reference?.path) ?? [];
        const templateId = candidateTemplateIds.length === 1 ? candidateTemplateIds[0] : null;
        let status: MatchStatus;
        if (!reference) status = 'unsupported';
        else if (templateId !== null) status = 'matched';
        else status = candidateTemplateIds.length ? 'ambiguous' : 'unmatched';
        matches[status]++;

        const template = templatesById.get(templateId);
        const placementTransform = transform(row);
        const floorId = row.floorId?.trim() ? row.floorId : null;
        const latitude = finite(row.latitude);
        const longitude = finite(row.longitude);
        const elevation = finite(row.elevation);
        const displayWebsite = row.displayWebsite === true;
        const issues: string[] = [];
        if (!floorId) issues.push('INSTANCE_FLOOR_MISSING');
        if (latitude === null || longitude === null || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
            issues.push('INSTANCE_ANCHOR_INVALID');
        }
        if (row.elevation != null && elevation === null) issues.push('INSTANCE_ELEVATION_INVALID');
        if (placementTransform.scale.some(value => value === null || value === 0)) issues.push('INSTANCE_SCALE_INVALID');
        if (placementTransform.rotation.includes(null)) issues.push('INSTANCE_ROTATION_INVALID');
        if (template && !template.active) issues.push('INSTANCE_TEMPLATE_INACTIVE');

        if (status === 'ambiguous') {
            for (const id of candidateTemplateIds) templatesById.get(id).impact.ambiguousInstanceCount++;
        }
        if (template) {
            const impact = template.impact;
            const floor = impact.floors.get(floorId) ?? { floorId, instanceCount: 0, displayWebsiteCount: 0 };
            impact.matchedInstanceCount++;
            impact.displayWebsiteCount += Number(displayWebsite);
            floor.instanceCount++;
            floor.displayWebsiteCount += Number(displayWebsite);
            impact.floors.set(floorId, floor);
        }
        return {
            uuid: row.uuid, name: row.name, assetReference: reference?.path ?? null,
            anchor: { floorId, latitude, longitude, elevation }, transform: placementTransform,
            active: row.active, displayWebsite, templateMatch: { status, templateId, candidateTemplateIds },
            issues, readiness: readiness(!template || template.issues.length > 0 || issues.length > 0)
        };
    });

    return {
        mode: 'staging-model-catalog' as const,
        readOnly: true as const,
        publishAllowed: false as const,
        templates: templates.map(template => {
            const { floors, ...impact } = templatesById.get(template.id).impact;
            return {
                ...template, readiness: readiness(template.issues.length > 0),
                impact: { ...impact, floors: [...floors.values()] }
            };
        }),
        instances,
        summary: { templateCount: templates.length, instanceCount: instances.length, matches }
    };
}
