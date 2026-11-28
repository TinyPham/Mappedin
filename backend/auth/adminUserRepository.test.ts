import assert from 'node:assert/strict';
import { createAdminUserRepository, AdminUserStoreUnavailableError } from './adminUserRepository';

type QueryExecution = {
    sql: string;
    inputs: Array<{ name: string; value: unknown }>;
};

const sqlTypes = {
    Int: { type: 'Int' },
    NVarChar: (length: number) => ({ type: 'NVarChar', length })
};

function createFakeDb(results: Array<any | Error>) {
    const executions: QueryExecution[] = [];
    const transactionEvents: string[] = [];
    function request() {
        const inputs: QueryExecution['inputs'] = [];
        return {
            input(name: string, _type: unknown, value: unknown) {
                inputs.push({ name, value });
                return this;
            },
            async query(sql: string) {
                executions.push({ sql, inputs });
                const result = results.shift();
                if (result instanceof Error) throw result;
                return result;
            }
        };
    }
    return {
        executions,
        transactionEvents,
        db: {
            request() {
                transactionEvents.push('pool request');
                return request();
            },
            transaction() {
                return {
                    async begin() { transactionEvents.push('begin'); },
                    request() {
                        transactionEvents.push('transaction request');
                        return request();
                    },
                    async commit() { transactionEvents.push('commit'); },
                    async rollback() { transactionEvents.push('rollback'); }
                };
            }
        }
    };
}

const dbRow = {
    Id: 7,
    Username: 'Adminmap',
    PasswordHash: 'scrypt$16384$8$1$salt$hash',
    Role: 'admin',
    IsActive: 1,
    TokenVersion: 3,
    MustChangePassword: 0,
    FailedLoginAttempts: 2,
    LockoutEnd: null,
    LastLoginAt: new Date('2026-10-20T03:00:00.000Z'),
    PasswordChangedAt: new Date('2026-10-19T03:00:00.000Z'),
    CreatedAt: new Date('2026-10-18T03:00:00.000Z'),
    UpdatedAt: new Date('2026-10-20T03:00:00.000Z')
};

async function run() {
    const fake = createFakeDb([
        { recordset: [{ IsAvailable: 1 }] },
        { recordset: [{ BootstrapInserted: 1 }] },
        { recordset: [dbRow] },
        { recordset: [dbRow] },
        { recordset: [{ ...dbRow, FailedLoginAttempts: 3 }] },
        { recordset: [{ ...dbRow, FailedLoginAttempts: 0, LastLoginAt: new Date('2026-10-20T04:00:00.000Z') }] },
        { recordset: [{ ...dbRow, TokenVersion: 4, FailedLoginAttempts: 0 }] }
    ]);
    const repository = createAdminUserRepository({
        getDbConnection: async () => fake.db as any,
        sql: sqlTypes as any
    });

    assert.equal(await repository.isAvailable(), true);
    assert.equal(await repository.ensureLegacyBootstrap('Adminmap', dbRow.PasswordHash), true);

    const userByName = await repository.getByUsername('Adminmap');
    assert.equal(userByName?.id, 7);
    assert.equal(userByName?.username, 'Adminmap');
    assert.equal(userByName?.passwordHash, dbRow.PasswordHash);
    assert.equal(userByName?.tokenVersion, 3);
    assert.equal(userByName?.failedLoginAttempts, 2);

    assert.equal((await repository.getById(7))?.username, 'Adminmap');
    assert.equal((await repository.recordLoginFailure(7, 5, 15))?.failedLoginAttempts, 3);
    assert.equal((await repository.recordLoginSuccess(7))?.failedLoginAttempts, 0);
    assert.equal((await repository.changePassword(7, 'scrypt$new'))?.tokenVersion, 4);

    const bootstrapInputs = Object.fromEntries(fake.executions[1].inputs.map((input) => [input.name, input.value]));
    assert.equal(bootstrapInputs.Username, 'Adminmap');
    assert.equal(bootstrapInputs.PasswordHash, dbRow.PasswordHash);

    const failureInputs = Object.fromEntries(fake.executions[4].inputs.map((input) => [input.name, input.value]));
    assert.equal(failureInputs.Id, 7);
    assert.equal(failureInputs.MaxAttempts, 5);
    assert.equal(failureInputs.LockoutMinutes, 15);

    const changeInputs = Object.fromEntries(fake.executions[6].inputs.map((input) => [input.name, input.value]));
    assert.equal(changeInputs.Id, 7);
    assert.equal(changeInputs.PasswordHash, 'scrypt$new');

    const operator = { ...dbRow, Id: 8, Role: 'operator', PermissionsJson: '["services:view"]' };
    const scoped = createFakeDb([
        { recordset: [operator] },
        { recordset: [{ ...operator, PermissionsJson: '["services:edit"]' }] },
        { recordset: [{ ...operator, PermissionsJson: null }] },
        { recordset: [{ ...operator, PermissionsJson: 'invalid' }] },
        { recordset: [dbRow, operator] },
        { recordset: [{ ...operator, MustChangePassword: 1 }] },
        {},
        { recordset: [{ ...operator, TokenVersion: 4, IsActive: 0, PreviousPermissionsJson: operator.PermissionsJson }] },
        { recordset: [{ ...operator, TokenVersion: 5, MustChangePassword: 1 }] },
        { recordset: [] }
    ]);
    const accounts = createAdminUserRepository({ getDbConnection: async () => scoped.db, sql: sqlTypes });
    assert.deepEqual((await accounts.getById(8))?.permissions, ['services:view']);
    assert.deepEqual((await accounts.getById(8))?.permissions, []);
    assert.deepEqual((await accounts.getById(8))?.permissions, []);
    assert.deepEqual((await accounts.getById(8))?.permissions, []);
    assert.equal((await accounts.listUsers())[0].permissions, null);
    assert.equal((await accounts.createOperator('worker', 'hash', ['services:view'], 7))?.mustChangePassword, true);
    assert.equal((await accounts.updateOperator(8, 3, ['services:view'], false, 7))?.tokenVersion, 4);
    assert.equal((await accounts.resetOperatorPassword(8, 4, 'hash2'))?.mustChangePassword, true);
    assert.equal(await accounts.updateOperator(8, 3, [], false, 7), null);
    assert.match(scoped.executions[5].sql, /N'operator'/);
    for (const execution of scoped.executions.slice(7)) {
        assert.match(execution.sql, /Role = N'operator' AND TokenVersion = @ExpectedVersion/);
        assert.match(execution.sql, /TokenVersion = TokenVersion \+ 1/);
    }
    assert.match(scoped.executions[8].sql, /MustChangePassword = 1/);
    assert.equal(scoped.executions[5].inputs.find(input => input.name === 'PermissionsJson')?.value, '["services:view"]');

    const missingDbRepository = createAdminUserRepository({
        getDbConnection: async () => null,
        sql: sqlTypes as any
    });
    await assert.rejects(() => missingDbRepository.isAvailable(), AdminUserStoreUnavailableError);
}

async function runAudit() {
    const actorId = 7;
    const targetId = 8;
    const grant = ['services:view', 'services:edit'];
    const operator = { ...dbRow, Id: targetId, Role: 'operator', PermissionsJson: JSON.stringify(grant) };
    const inputValues = (execution: QueryExecution) =>
        Object.fromEntries(execution.inputs.map(({ name, value }) => [name, value]));
    const create = createFakeDb([{ recordset: [operator] }, {}]);
    const repository = (fake: ReturnType<typeof createFakeDb>) =>
        createAdminUserRepository({ getDbConnection: async () => fake.db, sql: sqlTypes });

    assert.equal((await repository(create).createOperator('worker', 'hash', grant, actorId))?.id, targetId);
    assert.deepEqual(create.transactionEvents, ['begin', 'transaction request', 'transaction request', 'commit']);
    assert.match(create.executions[1].sql, /INSERT INTO dbo\.AdminUserPermissionAudit/);
    assert.deepEqual(inputValues(create.executions[1]), {
        ActorId: actorId, TargetId: targetId, EventType: 'initial',
        BeforePermissionsJson: '[]', AfterPermissionsJson: '["services:edit","services:view"]'
    });

    const empty = createFakeDb([{ recordset: [{ ...operator, PermissionsJson: '[]' }] }, {}]);
    await repository(empty).createOperator('worker', 'hash', [], actorId);
    assert.deepEqual(inputValues(empty.executions[1]), {
        ActorId: actorId, TargetId: targetId, EventType: 'initial',
        BeforePermissionsJson: '[]', AfterPermissionsJson: '[]'
    });

    const changedRow = { ...operator, TokenVersion: 4, PermissionsJson: '["assets:view"]',
        PreviousPermissionsJson: '["services:view", "services:edit"]' };
    const changed = createFakeDb([{ recordset: [changedRow] }, {}]);
    assert.equal((await repository(changed).updateOperator(targetId, 3, ['assets:view'], true, actorId))?.tokenVersion, 4);
    assert.deepEqual(changed.transactionEvents, ['begin', 'transaction request', 'transaction request', 'commit']);
    assert.match(changed.executions[0].sql, /DELETED\.PermissionsJson AS PreviousPermissionsJson/);
    assert.match(changed.executions[0].sql, /TokenVersion = @ExpectedVersion/);
    assert.deepEqual(inputValues(changed.executions[1]), {
        ActorId: actorId, TargetId: targetId, EventType: 'change',
        BeforePermissionsJson: '["services:edit","services:view"]', AfterPermissionsJson: '["assets:view"]'
    });

    const same = createFakeDb([{ recordset: [{ ...changedRow, IsActive: 0,
        PermissionsJson: '["services:edit","services:view"]' }] }]);
    assert.equal((await repository(same).updateOperator(targetId, 3, [...grant].reverse(), false, actorId))?.isActive, false);
    assert.deepEqual(same.transactionEvents, ['begin', 'transaction request', 'commit']);
    const stale = createFakeDb([{ recordset: [] }]);
    assert.equal(await repository(stale).updateOperator(targetId, 2, [], false, actorId), null);
    assert.deepEqual(stale.transactionEvents, ['begin', 'transaction request', 'commit']);

    const auditError = new Error('fixture insert failure');
    const failedCreate = createFakeDb([{ recordset: [operator] }, auditError]);
    await assert.rejects(repository(failedCreate).createOperator('worker', 'hash', grant, actorId), auditError);
    assert.deepEqual(failedCreate.transactionEvents, ['begin', 'transaction request', 'transaction request', 'rollback']);
    const failedUpdate = createFakeDb([{ recordset: [changedRow] }, auditError]);
    await assert.rejects(repository(failedUpdate).updateOperator(targetId, 3, ['assets:view'], true, actorId), auditError);
    assert.deepEqual(failedUpdate.transactionEvents, ['begin', 'transaction request', 'transaction request', 'rollback']);

    const occurredAt = new Date('2026-11-28T03:04:05.006Z');
    const row = { Id: 20, ActorId: actorId, TargetId: targetId, EventType: 'change', OccurredAt: occurredAt,
        BeforePermissionsJson: '["services:view"]', AfterPermissionsJson: '["assets:view"]' };
    const history = createFakeDb([{ recordset: [row, { ...row, Id: 19 }] }, { recordset: [{ ...row, Id: 19 }] }]);
    assert.deepEqual(await repository(history).listPermissionHistory(targetId, 1), {
        items: [{ id: 20, actorId, targetId, eventType: 'change', occurredAt,
            beforePermissions: ['services:view'], afterPermissions: ['assets:view'] }],
        nextBeforeId: 20
    });
    assert.match(history.executions[0].sql, /SELECT TOP \(@Take\) Id, ActorId, TargetId, EventType, OccurredAt,/);
    assert.match(history.executions[0].sql, /WHERE TargetId = @TargetId/);
    assert.match(history.executions[0].sql, /ORDER BY Id DESC/);
    assert.doesNotMatch(history.executions[0].sql, /PasswordHash|Username/);
    assert.equal(inputValues(history.executions[0]).Take, 2);
    assert.equal((await repository(history).listPermissionHistory(targetId, 1, 20)).nextBeforeId, null);
    assert.match(history.executions[1].sql, /Id < @BeforeId/);
    assert.equal(inputValues(history.executions[1]).BeforeId, 20);
}

runAudit().then(run)
    .then(() => console.log('adminUserRepository tests passed'))
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
