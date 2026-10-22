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
    return {
        executions,
        db: {
            request() {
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

    const missingDbRepository = createAdminUserRepository({
        getDbConnection: async () => null,
        sql: sqlTypes as any
    });
    await assert.rejects(() => missingDbRepository.isAvailable(), AdminUserStoreUnavailableError);
}

run()
    .then(() => console.log('adminUserRepository tests passed'))
    .catch((error) => {
        console.error(error);
        process.exit(1);
    });
