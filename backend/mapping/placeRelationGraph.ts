import {PlaceReadError} from '../places/placeRepository';

export type RelationEdge = {
    fromPlaceId: string;
    toPlaceId: string;
    kind: 'split' | 'merge';
};

const maxRelationEdges = 500;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isPlaceId(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value === value.trim();
}

function canonicalPlaceId(placeId: string): string {
    return uuidPattern.test(placeId) ? placeId.toLowerCase() : placeId;
}

function requireKnownPlace(placeId: string, known: ReadonlySet<string>): string {
    const canonical = canonicalPlaceId(placeId);
    if (!known.has(canonical)) {
        throw new PlaceReadError(409, 'RELATION_UNKNOWN_PLACE', `Place ${placeId} is missing from the relation graph's known Places.`);
    }
    return canonical;
}

function buildRelationGraph(edges: RelationEdge[], knownPlaceIds: Iterable<string>) {
    if (!Array.isArray(edges)) {
        throw new PlaceReadError(409, 'RELATION_INVALID_EDGE', 'Place relations must be an array of split or merge edges.');
    }
    if (edges.length > maxRelationEdges) {
        throw new PlaceReadError(409, 'RELATION_LIMIT_EXCEEDED', `Place relation history exceeds ${maxRelationEdges} edges.`);
    }

    const known = new Set<string>();
    for (const placeId of knownPlaceIds) known.add(canonicalPlaceId(placeId));

    const successors = new Map<string, Set<string>>();
    for (const edge of edges) {
        if (!edge || typeof edge !== 'object' || Array.isArray(edge)) {
            throw new PlaceReadError(409, 'RELATION_INVALID_EDGE', 'Each Place relation must be a split or merge edge.');
        }
        const {fromPlaceId, toPlaceId, kind} = edge;
        if (!isPlaceId(fromPlaceId) || !isPlaceId(toPlaceId) || (kind !== 'split' && kind !== 'merge')) {
            throw new PlaceReadError(409, 'RELATION_INVALID_EDGE', 'Place relations require two PlaceIds and a split or merge kind.');
        }
        const from = requireKnownPlace(fromPlaceId, known);
        const to = requireKnownPlace(toPlaceId, known);

        let targets = successors.get(from);
        if (!targets) {
            targets = new Set();
            successors.set(from, targets);
        }
        if (targets.has(to)) {
            throw new PlaceReadError(409, 'RELATION_DUPLICATE_EDGE', 'Place relation history contains a duplicate directed edge.');
        }
        targets.add(to);
    }

    const visitState = new Map<string, 'visiting' | 'visited'>();
    function visit(placeId: string): void {
        const state = visitState.get(placeId);
        if (state === 'visiting') {
            throw new PlaceReadError(409, 'RELATION_CYCLE', 'Place relation history contains a cycle.');
        }
        if (state === 'visited') return;

        visitState.set(placeId, 'visiting');
        for (const target of successors.get(placeId) ?? []) visit(target);
        visitState.set(placeId, 'visited');
    }

    for (const placeId of successors.keys()) visit(placeId);
    return {known, successors};
}

/** Validates the combined relation history across revisions. */
export function assertRelationGraph(edges: RelationEdge[], knownPlaceIds: Iterable<string>): void {
    buildRelationGraph(edges, knownPlaceIds);
}

/** Returns distinct terminal successors in ascending PlaceId order, with UUIDs in lowercase. */
export function resolveRelationSuccessors(edges: RelationEdge[], roots: string[], knownPlaceIds: Iterable<string>): string[] {
    const {known, successors} = buildRelationGraph(edges, knownPlaceIds);
    if (!Array.isArray(roots)) {
        throw new PlaceReadError(409, 'RELATION_INVALID_ROOT', 'Relation roots must be an array of PlaceIds.');
    }

    const pending: string[] = [];
    for (const root of roots) {
        if (!isPlaceId(root)) {
            throw new PlaceReadError(409, 'RELATION_INVALID_ROOT', 'Each relation root must be a PlaceId.');
        }
        pending.push(requireKnownPlace(root, known));
    }

    const visited = new Set<string>();
    const leaves: string[] = [];
    while (pending.length > 0) {
        const placeId = pending.pop()!;
        if (visited.has(placeId)) continue;
        visited.add(placeId);

        const targets = successors.get(placeId);
        if (targets) pending.push(...targets);
        else leaves.push(placeId);
    }

    return leaves.sort();
}
