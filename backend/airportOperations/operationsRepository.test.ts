import assert from 'node:assert/strict';
import express from 'express';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getAirportOperations } from './operationsRepository';
import { registerAirportOperationsRoutes } from './operationsRoutes';

async function run() {
    const root = path.resolve(__dirname, __filename.endsWith('.js') ? '../../..' : '../..');
    const configContent = readFileSync(path.join(root, 'src/config/airportOperations.json'), 'utf8');
    const config = JSON.parse(configContent);
    const current = getAirportOperations();
    for (const key of Object.keys(config)) assert.deepEqual(current[key], config[key], `preserve config field ${key}`);
    assert.equal(current.version, 'airport-operations-v1');
    assert.equal(current.profileId, 'full-t1');
    assert.equal(current.profile.id, current.profileId);
    assert.equal(current.overviewFloorId, 'f_36653dc40b36e121');
    assert.equal(current.gates.length, 49);
    assert.equal(current.counters.length, 234);
    assert.equal(current.zones.length, 9);
    const reassignedCounters = new Map([
        ['A1', 's_403ca4e87960533d'], ['B1', 's_a934b580769e2171'], ['B15', 's_8da5f3c5835eeee3'],
        ['C1', 's_2b5c16bc77792fce'], ['C15', 's_4bc2cadf54543d16'], ['D1', 's_e425661497a19970'],
        ['D15', 's_3ab82278059f3062'], ['E1', 's_79d65d597082bb03'], ['F1', 's_8904da2dc84b32fd'],
        ['G1', 's_2307c8e284a28b73'], ['G15', 's_acf192926b5d6f2d'], ['H1', 's_ffe254a14d243f83'],
        ['H15', 's_eb5debb2aee74bfc'], ['I1', 's_9b1101d553761c9c'], ['I15', 's_f814691583089111'],
        ['J1', 's_8d1a9ae8f7272ba0']
    ]);
    for (const [code, mappedinId] of reassignedCounters) {
        const match = code.match(/^([A-J])(\d+)$/)!;
        const counter = current.counters.find(item => item.island === match[1] && item.counterNo === Number(match[2]));
        assert.equal(counter?.mappedinId, mappedinId, `${code} uses the newly drawn check-in space`);
    }
    const formerSupervisorIds = new Set([
        's_e5b1b8b279f8041d', 's_d3aa18317cf4c958', 's_92d43ddf1e3a093e', 's_ee2750626f16e5b5',
        's_a8809379f02087a0', 's_865422805d0884cb', 's_343cbc4d3840e0b4', 's_bf2d2d1a8396a426',
        's_6812883ca3592058', 's_15aa51700e065178', 's_c7a43d46671a54de', 's_fa90b20ff5ba0213',
        's_7c748b49b26e1b8d', 's_a9e577a4dd1ef84b', 's_2159222c1eb93739', 's_824470af28783353'
    ]);
    assert.equal(current.counters.some(item => formerSupervisorIds.has(item.mappedinId)), false,
        'former counter spaces are no longer classified as check-in counters');
    assert.match(current.metadata.checksum, /^sha256:[a-f0-9]{64}$/);
    assert.equal(current.metadata.checksum, `sha256:${createHash('sha256').update(configContent).digest('hex')}`);
    for (const value of [null, 1, true, [], {}, '', ' full-t1 ']) {
        for (const field of ['profile', 'version']) {
            assert.throws(() => getAirportOperations({ [field]: value }), error =>
                (error as any).status === 400 && (error as any).code === 'INVALID_OPERATIONS_REQUEST');
        }
    }
    for (const gateNo of [9, 10, 17, 28, 34, 43, 44]) {
        const gate = current.gates.find(g => g.gateNo === gateNo);
        assert.ok(gate);
        assert.equal(gate.floorId, 'm_41a38d6d0411d397');
        assert.equal(gate.accessRole, 'departure');
    }
    const initial = getAirportOperations({ profile: 'initial-operations', version: current.version });
    assert.equal(initial.profileId, 'initial-operations');
    assert.deepEqual(initial.profile.openIslands, ['A', 'B', 'C', 'D']);
    assert.equal(initial.profile.counterLimits.D, 14);
    assert.equal(initial.gates.length, 49, 'profile selection preserves infrastructure metadata');
    assert.deepEqual(initial.gates, current.gates);
    initial.profile.openGateNos.length = 0;
    assert.ok(getAirportOperations({ profile: 'initial-operations' }).profile.openGateNos.length > 0);

    const app = express();
    registerAirportOperationsRoutes(app);
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    try {
        const address = server.address() as { port: number };
        const endpoint = `http://127.0.0.1:${address.port}/api/airport-operations`;
        const response = await fetch(endpoint);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), current);
        const selected = await fetch(`${endpoint}?profile=initial-operations&version=${current.version}`);
        assert.equal(selected.status, 200);
        assert.equal((await selected.json()).profileId, 'initial-operations');
        for (const query of [
            'profile=', 'version=', 'profile=%20', 'profile=bad%20id',
            'profile=full-t1&profile=initial-operations', 'version=x&version=y',
            'profile[id]=full-t1', 'version[id]=airport-operations-v1'
        ]) {
            const invalid = await fetch(`${endpoint}?${query}`);
            assert.equal(invalid.status, 400, query);
            assert.equal((await invalid.json()).code, 'INVALID_OPERATIONS_REQUEST');
        }
        for (const query of ['profile=missing', 'profile=__proto__', 'profile=constructor', 'version=airport-operations-v0']) {
            const unknown = await fetch(`${endpoint}?${query}`);
            assert.equal(unknown.status, 404, query);
            assert.equal((await unknown.json()).code, 'OPERATIONS_CONFIG_NOT_FOUND');
        }
        for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
            assert.equal((await fetch(endpoint, { method })).status, 404, method);
        }
    } finally {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    const source = readFileSync(path.join(root, 'backend/server.ts'), 'utf8');
    assert.match(source, /import\s*\{\s*registerAirportOperationsRoutes\s*\}\s*from\s*['"]\.\/airportOperations\/operationsRoutes['"]/);
    assert.match(source, /registerAirportOperationsRoutes\(app\)/);
    console.log('operationsRepository and operationsRoutes tests passed');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
