import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { consumeToken, register } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { HttpError } from '../server/error.ts';
import { createTransaction, transaction, updateTransaction, voidTransaction } from '../server/ledger.ts';
import { reassignExpenseCategory } from '../server/m3/bulk-expense-category.ts';
import { expenseCategorySplitService } from '../server/m3/expense-category-split-service.ts';
import { createAccount, createCategory, runCommand } from '../server/model.ts';
import type { Scope } from '../server/model.ts';

const code = (expected: string) => (error: unknown) => error instanceof HttpError && error.code === expected;

test('disposable PostgreSQL preserves split expense lifecycle and commits one winning revision', async () => {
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
    const ordinary = await inTransaction(pool, client => createTransaction(client, workspaceId, posting));
    const splits = expenseCategorySplitService(pool, { hosted: false, localTest: true, enabled: true });
    const allocations = [{ categoryId: category.id, amountPaise: '701' }, { categoryId: other.id, amountPaise: '299' }];
    const replace = (version: number) => splits.replace(scope, randomUUID(), { transactionId: source.id, version, allocations });
    const edit = (version: number, changes: Partial<typeof posting>, protect = true) => {
      const input = { ...posting, ...changes };
      return runCommand(pool, { scope, key: randomUUID(), operation: 'fixture.edit', payload: { version, input } },
        client => updateTransaction(client, workspaceId, source.id, version, input, protect));
    };
    const ledger = async () => (await pool.query(`SELECT account_id, signed_paise::text AS signed
      FROM ledger_entries WHERE workspace_id = $1 ORDER BY account_id, signed_paise`, [workspaceId])).rows;
    const initialLedger = await ledger();
    const split = await replace(source.version);
    for (const changes of [{ amount: '12.00' }, { categoryId: other.id }, { occurredAt: '2026-06-18T12:00:00+05:30' }]) {
      await assert.rejects(edit(split.version, changes), code('expense_split_clear_required'));
    }
    const bulk = { categoryId: other.id, items: [
      { id: ordinary.id, version: ordinary.version }, { id: source.id, version: split.version },
    ] };
    const bulkKey = randomUUID();
    await assert.rejects(runCommand(pool, { scope, key: bulkKey, operation: 'fixture.bulk', payload: bulk },
      client => reassignExpenseCategory(client, workspaceId, bulk, true)), code('expense_split_clear_required'));
    assert.equal((await pool.query('SELECT 1 FROM idempotency_keys WHERE workspace_id = $1 AND key = $2',
      [workspaceId, bulkKey])).rowCount, 0);
    assert.equal((await transaction(pool, workspaceId, ordinary.id)).categoryId, category.id);
    assert.equal((await transaction(pool, workspaceId, ordinary.id)).version, ordinary.version);
    const edited = await edit(split.version, { notes: 'Revised', occurredAt: '2026-06-17T06:30:00Z' });
    assert.equal(edited.version, split.version + 1);
    assert.equal(edited.notes, 'Revised');
    assert.deepEqual((await splits.read(scope, source.id)).allocations, split.allocations);
    await assert.rejects(edit(split.version, { notes: 'Stale' }), code('stale_version'));
    assert.deepEqual(await ledger(), initialLedger);

    const key = randomUUID();
    const clearPayload = { transactionId: source.id, version: edited.version };
    const results = await Promise.allSettled([splits.clear(scope, key, clearPayload), edit(edited.version, { notes: 'Racing' })]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    const loser = results.find(result => result.status === 'rejected');
    assert.ok(loser?.status === 'rejected' && code('stale_version')(loser.reason));
    const clearResult = results[0];
    const cleared = clearResult.status === 'fulfilled' ? clearResult.value : await splits.clear(scope, key,
      { transactionId: source.id, version: edited.version + 1 });
    assert.ok(cleared.changed);
    assert.deepEqual((await splits.read(scope, source.id)).allocations, []);
    if (clearResult.status === 'fulfilled') assert.deepEqual(await splits.clear(scope, key, clearPayload), cleared);
    else assert.deepEqual(await splits.clear(scope, key, { ...clearPayload, version: edited.version + 1 }), cleared);
    assert.equal((await pool.query(`SELECT 1 FROM expense_category_split_events
      WHERE workspace_id = $1 AND transaction_id = $2 AND allocations = '[]'::jsonb`,
    [workspaceId, source.id])).rowCount, 1);
    assert.deepEqual(await ledger(), initialLedger);
    const reapplied = await replace(cleared.version);
    const voided = await runCommand(pool, { scope, key: randomUUID(), operation: 'fixture.void', payload: reapplied.version },
      client => voidTransaction(client, workspaceId, source.id, reapplied.version));
    assert.ok(voided.voidedAt);
    assert.deepEqual(await splits.read(scope, source.id),
      { version: voided.version, editable: false, allocations: reapplied.allocations });
    await assert.rejects(splits.clear(scope, randomUUID(), { transactionId: source.id, version: voided.version }), code('invalid_expense'));
    assert.deepEqual(await ledger(), [{ account_id: account.id, signed: '-1000' }]);
  } finally {
    await pool.end();
  }
});
