import assert from 'node:assert/strict';
import test from 'node:test';
import sql from 'mssql';
import { readCuratedFloorEvidence } from './floorPlanningEvidence';

function transaction(recordset: unknown[]) {
    const parameters = new Map<string, unknown>();
    const statements: string[] = [];
    const request = {
        input(name: string, _type: unknown, value: unknown) {
            parameters.set(name, value);
            return request;
        },
        async query(statement: string) {
            statements.push(statement.replace(/\s+/g, ' ').trim());
            return { recordset };
        }
    };
    const tx = { request: () => request } as unknown as sql.Transaction;
    return { tx, parameters, statements };
}

test('preserves every registry floor and only reports place counts for confirmed bindings', async () => {
    const counts = { translationCount: 2, placeCount: 8, modelCount: 3, kioskCount: 4, assetCount: 5 };
    const cases = [
        { floorId: 'bound', lifecycle: 'published', candidateKey: 'source-key', bindingCount: 1, keyUseCount: 1, state: 'bound' },
        { floorId: 'missing', lifecycle: 'draft', candidateKey: null, bindingCount: null, keyUseCount: null, state: 'missing' },
        { floorId: 'blank', lifecycle: 'published', candidateKey: '  ', bindingCount: 1, keyUseCount: 1, state: 'missing' },
        { floorId: 'multiple', lifecycle: 'retired', candidateKey: 'one-of-two', bindingCount: 2, keyUseCount: 1, state: 'ambiguous' },
        { floorId: 'shared', lifecycle: 'published', candidateKey: 'shared-key', bindingCount: 1, keyUseCount: 2, state: 'ambiguous' }
    ];
    const { tx } = transaction(cases.map(({ state, ...row }) => ({
        ...row, ...counts, legacyFloorKey: `legacy-${row.floorId}`
    })));

    assert.deepEqual(await readCuratedFloorEvidence(tx, sql), cases.map(({ floorId, lifecycle, state }) => ({
        floorId,
        legacyFloorKey: `legacy-${floorId}`,
        lifecycle,
        bindingSourceFloorKey: state === 'bound' ? 'source-key' : null,
        bindingState: state,
        ...counts,
        placeCount: state === 'bound' ? 8 : 0
    })));
});

test('uses one parameterized read scoped to the published WP03 source and versions', async () => {
    const { tx, parameters, statements } = transaction([]);

    assert.deepEqual(await readCuratedFloorEvidence(tx, sql), []);
    assert.deepEqual(Object.fromEntries(parameters), { sourceKey: 'legacy-import:v1', version: 1, published: 'published' });
    assert.equal(statements.length, 1);
    const [statement] = statements;
    assert.match(statement, /^WITH\b/i);
    assert.doesNotMatch(statement, /\b(?:INSERT|UPDATE|DELETE|MERGE|EXEC|INTO)\b/i);
    assert.match(statement, /FROM dbo\.MapSources s WHERE s\.SourceKey COLLATE Latin1_General_100_BIN2 = @sourceKey AND DATALENGTH\(s\.SourceKey\) = DATALENGTH\(@sourceKey\) AND s\.IsPublished = 1/i);
    assert.match(statement, /FROM dbo\.FloorBindingVersions b JOIN LegacySource s ON s\.SourceArtifactId = b\.SourceArtifactId WHERE b\.VersionNo = @version AND b\.ReleaseState = @published/i);
    assert.match(statement, /FROM dbo\.GeometryBindingVersions g JOIN LegacySource s ON s\.SourceArtifactId = g\.SourceArtifactId WHERE g\.VersionNo = @version AND g\.ReleaseState = @published AND g\.IsCurrent = 1/i);
    assert.match(statement, /COUNT\(DISTINCT g\.PlaceId\)/i);
    assert.match(statement, /FROM dbo\.FloorRegistry f LEFT JOIN FloorBindings b ON b\.FloorId = f\.FloorId LEFT JOIN PlaceCounts p ON p\.FloorId = f\.FloorId/i);
    for (const [table, column] of Object.entries({ Translation_Floors: 'MappedinId', Models3D: 'FloorId', KioskDevices: 'FloorId', LocationAsset: 'FloorId' })) {
        assert.match(statement, new RegExp(`COUNT\\(\\*\\) FROM dbo\\.${table} r WHERE NULLIF\\(LTRIM\\(RTRIM\\(r\\.${column}\\)\\), N''\\) = f\\.LegacyFloorKey`, 'i'));
    }
});
