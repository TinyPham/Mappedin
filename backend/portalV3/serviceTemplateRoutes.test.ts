import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { conflict, missing } from './model';
import { registerServiceTemplateRoutes } from './serviceTemplateRoutes';
import { validateServiceTemplate, type ServiceTemplate, type ServiceTemplateInput } from './serviceTemplateModel';
import type { ServiceTemplateRepository } from './serviceTemplateRepository';

const path = '/api/admin/v3/service-templates';
const templateId = '6eb7d0f9-a366-46f8-8dd3-d473ba62bff2';
const template = {
    label: '  Xe buýt nội bộ  ', capacityUnit: ' ghế ',
    value: {
        kind: 'shuttle', names: { VN: 'Xe đưa đón' }, placeIds: [], active: true, channels: ['web', 'mobile'],
        resources: [
            { key: 'stop', label: 'Điểm đón xe', kind: 'zone' },
            { key: 'seats', label: 'Ghế', kind: 'capacity', parentKey: 'stop', capacity: 20 }
        ],
        actions: [{ key: 'schedule', kind: 'website', label: 'Lịch xe', url: 'https://service.invalid/shuttle' }]
    }
};

test('templates reuse service rules and supply neutral defaults for a new draft', () => {
    const parsed = validateServiceTemplate(template);
    assert.equal(parsed.label, 'Xe buýt nội bộ');
    assert.equal(parsed.capacityUnit, 'ghế');
    assert.deepEqual(parsed.value.names, { vi: 'Xe đưa đón' });
    assert.equal(parsed.value.active, false);
    assert.equal(parsed.value.resources[1].capacity, 20);
    assert.equal(parsed.value.actions[0].url, 'https://service.invalid/shuttle');
    assert.equal(template.value.active, true);
});

test('template validation rejects binding reuse, unsupported actions, and invalid service hierarchies', () => {
    for (const value of [
        { ...template.value, placeIds: [templateId] },
        { ...template.value, resources: [{ ...template.value.resources[0], floorId: templateId }] },
        { ...template.value, resources: [{ ...template.value.resources[0], externalRef: { providerKey: 'fixture', code: '123' } }] },
        { ...template.value, resources: [template.value.resources[1]] },
        { ...template.value, resources: [{ ...template.value.resources[0], capacity: -1 }] },
        { ...template.value, actions: [{ ...template.value.actions[0], kind: 'direct-booking' }] },
        { ...template.value, actions: [{ ...template.value.actions[0], url: 'https://user:pass@service.invalid' }] },
        { ...template.value, names: { vi: 'x'.repeat(33_000) } }
    ]) assert.throws(() => validateServiceTemplate({ ...template, value }), { status: 400 });
});

async function serve(t: TestContext, enabled = true) {
    const app = express();
    app.use(express.json());
    let row: ServiceTemplate | null = null;
    let accessCount = 0;
    function read(id: string) {
        accessCount++;
        if (row?.id !== id) return missing();
        return structuredClone(row);
    }
    function saved(input: ServiceTemplateInput, revision: number, actor: string) {
        row = { ...structuredClone(input), id: templateId, revision, updatedBy: actor, updatedAt: '2026-11-26T03:00:00.000Z' };
        return structuredClone(row);
    }
    const repository: ServiceTemplateRepository = {
        async list(offset, limit) {
            accessCount++;
            assert.equal(limit, 20);
            return { items: offset === 0 && row ? [structuredClone(row)] : [], nextOffset: null };
        },
        async get(id) { return read(id); },
        async create(input, actor) { accessCount++; return saved(input, 1, actor); },
        async update(id, expected, input, actor) {
            if (read(id).revision !== expected) return conflict('SERVICE_TEMPLATE_STALE', 'Stale fixture');
            return saved(input, expected + 1, actor);
        },
        async archive(id, expected) {
            if (read(id).revision !== expected) return conflict('SERVICE_TEMPLATE_STALE', 'Stale fixture');
            row = null;
            return { id, revision: expected + 1, archived: true };
        }
    };
    registerServiceTemplateRoutes(app, {
        repository, enabled: () => enabled, requireAdmin(req, res, next) {
            const mode = req.get('x-fixture-admin');
            if (!mode) return void res.sendStatus(401);
            Object.assign(req, { admin: { role: 'admin', sub: 'test-operator' },
                adminAuthMode: mode === 'legacy' ? 'legacy' : 'database',
                adminAccount: { id: 1, mustChangePassword: mode === 'must-change' } });
            next();
        }
    });
    const server = app.listen(0, '127.0.0.1');
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return {
        get accessCount() { return accessCount; },
        send: (suffix = '', body?: unknown, headers: Record<string, string> = {}) => fetch(origin + path + suffix, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { 'content-type': 'application/json', 'x-fixture-admin': 'database', origin, ...headers },
            body: body === undefined ? undefined : JSON.stringify(body)
        })
    };
}

test('the admin route previews, creates, edits, copies and archives a template without writing a service', async t => {
    const portal = await serve(t);
    const preview = await portal.send('/preview', template);
    assert.equal(preview.status, 200);
    assert.equal((await preview.json()).template.value.active, false);
    assert.equal(portal.accessCount, 0);

    const created = await portal.send('', template);
    assert.equal(created.status, 201);
    assert.equal(created.headers.get('cache-control'), 'no-store');
    const row = await created.json();
    assert.equal(row.updatedBy, 'test-operator');
    assert.equal(row.revision, 1);
    assert.deepEqual(await (await portal.send()).json(), { items: [row], nextOffset: null });
    assert.deepEqual(await (await portal.send('/' + templateId)).json(), row);

    const edited = await portal.send('/' + templateId, { expectedRevision: 1, template: { ...template, label: 'Xe đưa đón' } });
    assert.equal(edited.status, 200);
    assert.equal((await edited.json()).revision, 2);
    const stale = await portal.send('/' + templateId + '/use', { expectedRevision: 1 });
    assert.equal(stale.status, 409);
    const copy = await portal.send('/' + templateId + '/use', { expectedRevision: 2 });
    assert.equal(copy.status, 200);
    const used = await copy.json();
    assert.equal(used.template.label, 'Xe đưa đón');
    assert.deepEqual(used.value, { ...row.value, active: false });
    assert.equal((await (await portal.send('/' + templateId)).json()).revision, 2);

    assert.equal((await portal.send('/' + templateId + '/archive', { expectedRevision: 1 })).status, 409);
    assert.deepEqual(await (await portal.send('/' + templateId + '/archive', { expectedRevision: 2 })).json(),
        { id: templateId, revision: 3, archived: true });
    assert.equal((await portal.send('/' + templateId)).status, 404);
    assert.deepEqual((await (await portal.send()).json()).items, []);
});

test('template routes fail closed before storage for disabled, unauthorized or malformed requests', async t => {
    const portal = await serve(t);
    for (const [response, status] of [
        [await portal.send('', undefined, { 'x-fixture-admin': '' }), 401],
        [await portal.send('', undefined, { 'x-fixture-admin': 'legacy' }), 403],
        [await portal.send('/preview', template, { 'x-fixture-admin': 'must-change' }), 403],
        [await portal.send('', template, { origin: 'null' }), 403],
        [await portal.send('?site=other'), 400],
        [await portal.send('?offset=abc'), 400],
        [await portal.send('/bad-id'), 400],
        [await portal.send('', { ...template, siteId: 'other' }), 400]
    ] as const) assert.equal(response.status, status);
    assert.equal(portal.accessCount, 0);
    const disabled = await serve(t, false);
    assert.equal((await disabled.send()).status, 503);
    assert.equal(disabled.accessCount, 0);
});
