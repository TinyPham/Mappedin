import assert from 'node:assert/strict';
import test from 'node:test';
import { createServiceTemplateRepository } from './serviceTemplateRepository';
import type { ServiceTemplateInput } from './serviceTemplateModel';

type Types = Parameters<typeof createServiceTemplateRepository>[0]['sql'];
type Pool = Parameters<typeof createServiceTemplateRepository>[0]['pool'];
type Row = { TemplateId: string; Revision: number; TemplateJson: string; UpdatedBy: string; UpdatedAt: Date; Archived: boolean };

const input: ServiceTemplateInput = {
    label: 'Bãi đỗ', capacityUnit: 'ô đỗ',
    value: { kind: 'parking', names: { vi: 'Bãi đỗ' }, placeIds: [], resources: [], actions: [],
        channels: ['web'], active: false }
};

function database(name = 'MappedIn3DModels_STG') {
    const rows = new Map<string, Row>();
    const audit: Record<string, unknown>[] = [];
    const lockModes: string[] = [];
    let failAudit = false;
    let transactions = 0;
    const types = { ISOLATION_LEVEL: { SERIALIZABLE: 4 }, NVarChar: () => null, VarChar: () => null } as unknown as Types;
    const next = (params: Record<string, any>, revision: number, value: string, archived = false): Row => ({
        TemplateId: params.id, Revision: revision, TemplateJson: value, UpdatedBy: params.actor,
        UpdatedAt: new Date('2026-11-26T03:00:00Z'), Archived: archived
    });
    const pool = { transaction() {
        transactions++;
        let backup: typeof rows;
        let auditLength: number;
        return {
            async begin() { backup = new Map(rows); auditLength = audit.length; },
            async commit() {},
            async rollback() {
                rows.clear();
                for (const [key, row] of backup) rows.set(key, row);
                audit.length = auditLength;
            },
            request() {
                const params: Record<string, any> = {};
                return {
                    input(key: string, _type: unknown, value: unknown) { params[key] = value; return this; },
                    async query(sql: string) {
                        const query = sql.replace(/\s+/g, ' ').trim();
                        const result = (...recordset: unknown[]) => ({ recordset });
                        if (query.startsWith('SELECT DB_NAME()')) return result({ db: name, id: 2, sourceId: 1 });
                        if (query.includes('sp_getapplock')) {
                            lockModes.push(/@LockMode=N'(\w+)'/.exec(query)?.[1] ?? '');
                            return result({ lockStatus: 0 });
                        }
                        const key = `${params.site}:${params.id}`;
                        const existing = rows.get(key);
                        assert.equal(typeof params.site, 'string');
                        if (query.startsWith('INSERT dbo.AuditLogs')) {
                            if (failAudit) throw Error('fixture audit failure');
                            audit.push({ ...params });
                            return result();
                        }
                        assert.match(query, /dbo\.ServiceTemplates/);
                        if (query.startsWith('INSERT')) {
                            assert.ok(!existing);
                            const row = next(params, 1, params.value);
                            rows.set(key, row);
                            return result(row);
                        }
                        assert.match(query, /SiteId=@site/);
                        assert.match(query, /ArchivedAt IS NULL/);
                        if (query.startsWith('UPDATE')) {
                            assert.match(query, /Revision=@expected/);
                            if (!existing || existing.Archived || existing.Revision !== params.expected) return result();
                            const row = next(params, params.expected + 1, params.value ?? existing.TemplateJson,
                                query.includes('ArchivedAt=SYSUTCDATETIME()'));
                            rows.set(key, row);
                            return result(row);
                        }
                        if (params.id) return existing && !existing.Archived ? result(existing) : result();
                        return result(...Array.from(rows.entries())
                            .filter(([key, row]) => key.startsWith(params.site + ':') && !row.Archived)
                            .slice(params.offset, params.offset + params.take).map(([, row]) => row));
                    }
                };
            }
        };
    } } as unknown as Pool;
    return { pool, types, audit, lockModes, get transactions() { return transactions; },
        rejectNextAudit() { failAudit = true; } };
}

test('SQL fixture keeps active templates across repository instances, scoped by site and revision', async () => {
    const db = database();
    const repo = (site = 'default') => createServiceTemplateRepository({ pool: db.pool, sql: db.types, site, enabled: () => true });
    const first = await repo().create(input, 'operator');
    const second = await repo().create({ ...input, label: 'Lounge' }, 'operator');
    const reread = await repo().get(first.id);
    assert.deepEqual(reread, first);
    assert.deepEqual(await repo('other').list(0, 1), { items: [], nextOffset: null });
    await assert.rejects(repo('other').get(first.id), { status: 404 });
    assert.deepEqual(await repo().list(0, 1), { items: [first], nextOffset: 1 });
    assert.deepEqual(await repo().list(1, 1), { items: [second], nextOffset: null });

    const edited = await repo().update(first.id, 1, { ...input, label: 'Bãi đỗ A' }, 'reviewer');
    assert.equal(edited.revision, 2);
    await assert.rejects(repo().update(first.id, 1, input, 'operator'), { code: 'SERVICE_TEMPLATE_STALE' });
    assert.deepEqual(await repo().archive(first.id, 2, 'reviewer'), { id: first.id, revision: 3, archived: true });
    await assert.rejects(repo().get(first.id), { status: 404 });
    assert.deepEqual(await repo().list(0, 20), { items: [second], nextOffset: null });
    assert.deepEqual(db.audit.map(({ action, actor, revision }) => ({ action, actor, revision })), [
        { action: 'create', actor: 'operator', revision: 1 }, { action: 'create', actor: 'operator', revision: 1 },
        { action: 'update', actor: 'reviewer', revision: 2 }, { action: 'archive', actor: 'reviewer', revision: 3 }
    ]);
    assert.deepEqual(db.lockModes.slice(0, 3), ['Exclusive', 'Exclusive', 'Shared']);
});

test('SQL fixture rolls back a template write when its audit write fails', async () => {
    const db = database();
    const repo = createServiceTemplateRepository({ pool: db.pool, sql: db.types, site: 'default', enabled: () => true });
    const first = await repo.create(input, 'operator');
    db.rejectNextAudit();
    await assert.rejects(repo.update(first.id, 1, { ...input, label: 'new' }, 'operator'), /fixture audit failure/);
    assert.deepEqual(await repo.get(first.id), first);
    assert.equal(db.audit.length, 1);
});

test('SQL adapter honors runtime enablement and independent database identity', async () => {
    const db = database('MappedIn3DModels');
    const repo = (enabled: boolean) => createServiceTemplateRepository({
        pool: db.pool, sql: db.types, site: 'default', enabled: () => enabled
    });
    await assert.rejects(repo(false).list(0, 20), { code: 'SERVICE_TEMPLATES_DISABLED' });
    assert.equal(db.transactions, 0);
    await assert.rejects(repo(true).create(input, 'operator'), { code: 'STAGING_ONLY' });
    assert.equal(db.audit.length, 0);
    assert.equal(db.lockModes.length, 0);
});
