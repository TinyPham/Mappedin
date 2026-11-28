import assert from 'node:assert/strict';
import test from 'node:test';
import {PlaceReadError} from '../places/placeRepository';
import {assertRelationGraph, resolveRelationSuccessors, type RelationEdge} from './placeRelationGraph';

function edge(fromPlaceId: string, toPlaceId: string, kind: RelationEdge['kind'] = 'split'): RelationEdge {
    return {fromPlaceId, toPlaceId, kind};
}

function assertConflict(action: () => unknown, code: string): void {
    assert.throws(action, error => error instanceof PlaceReadError && error.status === 409 && error.code === code);
}

test('resolves a split through reconverging branches and deduplicates overlapping roots', () => {
    const edges = [edge('original', 'right'), edge('original', 'left'),
        edge('left', 'merged', 'merge'), edge('right', 'merged', 'merge'),
        edge('merged', 'terminal-b'), edge('merged', 'terminal-a')];
    const places = ['original', 'right', 'left', 'merged', 'terminal-a', 'terminal-b', 'standalone'];
    const roots = ['terminal-b', 'original', 'right', 'standalone', 'original'];
    const expected = ['standalone', 'terminal-a', 'terminal-b'];

    assert.doesNotThrow(() => assertRelationGraph(edges, new Set(places)));
    assert.deepEqual(resolveRelationSuccessors(edges, roots, places.values()), expected);
    assert.deepEqual(resolveRelationSuccessors([...edges].reverse(), [...roots].reverse(), places), expected);
    assert.deepEqual(resolveRelationSuccessors([], roots, places), ['original', 'right', 'standalone', 'terminal-b']);
    assert.deepEqual(resolveRelationSuccessors(edges, [], places), []);
});

test('rejects a transitive cycle formed by otherwise valid revisions, even outside the requested roots', () => {
    const places = ['a', 'b', 'c', 'standalone'];
    const history = [edge('a', 'b'), edge('b', 'c', 'merge')];
    const nextRevision = [edge('c', 'a')];
    assert.doesNotThrow(() => assertRelationGraph(history, places));
    assert.doesNotThrow(() => assertRelationGraph(nextRevision, places));

    const combined = [...history, ...nextRevision];
    assertConflict(() => assertRelationGraph(combined, places), 'RELATION_CYCLE');
    assertConflict(() => resolveRelationSuccessors(combined, ['standalone'], places), 'RELATION_CYCLE');
    assertConflict(() => assertRelationGraph([edge('a', 'a')], places), 'RELATION_CYCLE');
});

test('rejects duplicate directed edges even when their relation kinds differ', () => {
    const places = ['a', 'b'];
    for (const duplicate of [edge('a', 'b'), edge('a', 'b', 'merge')]) {
        const edges = [edge('a', 'b'), duplicate];
        assertConflict(() => assertRelationGraph(edges, places), 'RELATION_DUPLICATE_EDGE');
    }
});

test('matches release UUIDs case-insensitively and returns canonical lowercase UUIDs', () => {
    const from = 'aaaaaaaa-1111-4111-8111-111111111111';
    const to = 'bbbbbbbb-2222-4222-8222-222222222222';
    const places = [from.toUpperCase(), to.toUpperCase(), 'Other'];
    const edges = [edge(from, to.toUpperCase())];

    assert.deepEqual(resolveRelationSuccessors(edges, [from.toUpperCase(), to, 'Other'], places), ['Other', to]);
    assertConflict(() => assertRelationGraph([...edges, edge(from.toUpperCase(), to)], places), 'RELATION_DUPLICATE_EDGE');
    assertConflict(() => assertRelationGraph([...edges, edge(to, from.toUpperCase())], places), 'RELATION_CYCLE');
    assertConflict(() => resolveRelationSuccessors([], ['other'], places), 'RELATION_UNKNOWN_PLACE');
});

test('rejects unknown endpoints and roots', () => {
    const places = ['a', 'b'];
    for (const edges of [[edge('a', 'missing')], [edge('missing', 'b')]]) {
        assertConflict(() => assertRelationGraph(edges, places), 'RELATION_UNKNOWN_PLACE');
    }
    assertConflict(() => resolveRelationSuccessors([], ['missing'], places), 'RELATION_UNKNOWN_PLACE');
});

test('rejects malformed edges and roots with stable conflict codes', () => {
    const places = ['a', 'b'];
    for (const invalid of [null, [], {}, {toPlaceId: 'b', kind: 'split'}, edge('', 'b'), edge('a', ' b'),
        {...edge('a', 'b'), toPlaceId: 42}, {...edge('a', 'b'), kind: 'move'}]) {
        assertConflict(() => assertRelationGraph([invalid as RelationEdge], places), 'RELATION_INVALID_EDGE');
    }
    assertConflict(() => assertRelationGraph(new Array<RelationEdge>(1), places), 'RELATION_INVALID_EDGE');
    assertConflict(() => assertRelationGraph(null as unknown as RelationEdge[], places), 'RELATION_INVALID_EDGE');
    for (const roots of [[''], [' a'], [42], new Array<string>(1), null]) {
        assertConflict(() => resolveRelationSuccessors([], roots as string[], places), 'RELATION_INVALID_ROOT');
    }
});

test('accepts 500 edges and rejects 501 independently of the count of known Places', () => {
    const places = Array.from({length: 502}, (_, index) => `place-${index}`);
    const edges = places.slice(1).map((to, index) => edge(places[index], to));

    assert.deepEqual(resolveRelationSuccessors(edges.slice(0, 500), [places[0]], places), [places[500]]);
    assertConflict(() => assertRelationGraph(edges, places), 'RELATION_LIMIT_EXCEEDED');
    assertConflict(() => resolveRelationSuccessors(edges, [places[0]], places), 'RELATION_LIMIT_EXCEEDED');
});
