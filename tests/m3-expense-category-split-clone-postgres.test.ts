import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { consumeToken, register } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { HttpError } from '../server/error.ts';
import { createTransaction } from '../server/ledger.ts';
import { cloneFixtureTransaction } from '../server/m3/expense-category-split-clone.ts';
import { expenseCategorySplitService } from '../server/m3/expense-category-split-service.ts';
import { createAccount, createCategory, runCommand, updateCategory } from '../server/model.ts';
import type { Scope } from '../server/model.ts';

const code = (expected: string) => (error: unknown) => error instanceof HttpError && error.code === expected;

test('disposable PostgreSQL clones split allocations exactly once and rolls back invalid copies', async () => {
  assert.ok(process.env.CI === 'true' && process.env.GITHUB_ACTIONS === 'true'
    && process.env.EXPENSEER_CI_M2_DISPOSABLE === '1' && process.env.EXPENSEER_CI_SPLIT_STORAGE === '1');
  const url = localDatabaseUrl(process.env.TEST_DATABASE_URL, 'expenseer_test');
  const target = new URL(url);
  assert.equal(target.hostname, '127.0.0.1');
  assert.equal(target.port, '55432');
  assert.equal(target.username, 'expenseer_test');
  const pool = database(url);
  try {
    const identity = await pool.query(`SELECT current_database() AS database, current_user AS role,
      host(inet_server_addr()) AS host, inet_server_port() AS port,
      has_database_privilege(current_user, 'expenseer_dev', 'CONNECT') AS dev_connect`);
    assert.deepEqual(identity.rows, [{ database: 'expenseer_test', role: 'expenseer_test',
      host: '127.0.0.1', port: 55432, dev_connect: false }]);
    const email = 'split-lifecycle-' + randomUUID() + '@example.test';
    const issued = await register(pool, { email, password: randomUUID(), name: 'Fictional lifecycle owner' }, true);
    assert.ok(issued.localToken);
    await consumeToken(pool, 'verify', issued.localToken);
    const { rows: [scope] } = await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId", m.user_id AS "userId"
      FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1 AND m.role = 'owner'`, [email]);
    assert.ok(scope);
    const { workspaceId } = scope;
    const account = await inTransaction(pool, client => createAccount(client, workspaceId,
      { name: 'Fictional cash', kind: 'cash', opening: '50.00' }));
    const category = await inTransaction(pool, client => createCategory(client, workspaceId, { name: 'Fictional food', kind: 'expense' }));
    const other = await inTransaction(pool, client => createCategory(client, workspaceId, { name: 'Fictional travel', kind: 'expense' }));
    const posting = { kind: 'expense' as const, accountId: account.id, categoryId: category.id,
      amount: '10.00', occurredAt: '2026-06-17T12:00:00+05:30', notes: 'Original' };
    const source = await inTransaction(pool, client => createTransaction(client, workspaceId, posting));

    const splits = expenseCategorySplitService(pool, { hosted: false, localTest: true, enabled: true });
    const allocations = [{ categoryId: category.id, amountPaise: '701' }, { categoryId: other.id, amountPaise: '299' }];
    await splits.replace(scope, randomUUID(), { transactionId: source.id, version: source.version, allocations });
    const before = await splits.read(scope, source.id);
    const input = { version: before.version, transaction: { ...posting, notes: 'Fictional cloned draft' } };
    const clone = (key: string, payload = input) =>
      runCommand(pool, { scope, key, operation: 'transaction.fixture-clone', payload: { sourceId: source.id, ...payload } },
        client => cloneFixtureTransaction(client, scope, source.id, payload));
    const key = randomUUID();
    const [first, replay] = await Promise.all([clone(key), clone(key)]);
    assert.deepEqual(first, replay);
    assert.notEqual(first.id, source.id);
    assert.deepEqual((await splits.read(scope, first.id)).allocations, before.allocations);
    assert.deepEqual(await splits.read(scope, source.id), before);
    await assert.rejects(clone(key, { ...input, transaction: { ...input.transaction, notes: 'Changed' } }),
      code('idempotency_mismatch'));
    await assert.rejects(clone(randomUUID(), { ...input, version: input.version - 1 }), code('stale_version'));
    await assert.rejects(inTransaction(pool, client =>
      cloneFixtureTransaction(client, { ...scope, workspaceId: randomUUID() }, source.id, input)), code('not_found'));
    const priorCount = (await pool.query('SELECT id FROM transactions WHERE workspace_id = $1', [workspaceId])).rowCount;
    assert.equal(priorCount, 2);
    await inTransaction(pool, client => updateCategory(client, workspaceId, other.id, { version: other.version, archived: true }));
    const rejectedKey = randomUUID();
    await assert.rejects(clone(rejectedKey), code('unavailable_category'));
    assert.equal((await pool.query('SELECT id FROM transactions WHERE workspace_id = $1', [workspaceId])).rowCount, priorCount);
    assert.equal((await pool.query('SELECT 1 FROM idempotency_keys WHERE workspace_id = $1 AND key = $2',
      [workspaceId, rejectedKey])).rowCount, 0);
    assert.deepEqual(await splits.read(scope, source.id), before);
    assert.deepEqual((await pool.query('SELECT count(*)::int AS count FROM expense_category_split_events WHERE workspace_id = $1',
      [workspaceId])).rows, [{ count: 2 }]);
  } finally {
    await pool.end();
  }
});
