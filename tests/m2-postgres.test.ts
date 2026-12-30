import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { register } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { createTransaction } from '../server/ledger.ts';
import { runCsvImportCommand } from '../server/m2/csv-command.ts';
import { previewImportDecisions } from '../server/m2/csv-plan.ts';
import { loadBoundedImportSnapshot } from '../server/m2/csv-snapshot.ts';
import { readStatementComparison } from '../server/m2/reconciliation-query.ts';
import { categories, createAccount, runCommand } from '../server/model.ts';
import type { Scope } from '../server/model.ts';

test('same-workspace writes block import, invalidate stale duplicate review, and allow exact replay', async () => {
  assert.ok(process.env.CI === 'true' && process.env.GITHUB_ACTIONS === 'true'
    && process.env.EXPENSEER_CI_M2_DISPOSABLE === '1', 'Run only in the dedicated CI fixture.');
  const url = localDatabaseUrl(process.env.TEST_DATABASE_URL, 'expenseer_test');
  assert.equal(new URL(url).port, '55432');
  assert.equal(new URL(url).username, 'expenseer_test');
  const pool = database(url);
  let releaseWriter = () => {};
  let writer: Promise<unknown> | undefined;
  let importing: Promise<unknown> | undefined;
  try {
    const { rows: identity } = await pool.query(`SELECT current_database() AS db, current_user AS role,
      host(inet_server_addr()) AS host, inet_server_port() AS port`);
    assert.deepEqual(identity, [{ db: 'expenseer_test', role: 'expenseer_test', host: '127.0.0.1', port: 55432 }]);
    const email = 'm2-' + randomUUID() + '@example.test';
    await register(pool, { email, name: 'Fictional M2 owner', password: randomUUID() }, false);
    const { rows: [scope] } = await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId", u.id AS "userId"
      FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.email = $1`, [email]);
    assert.ok(scope);
    const account = await runCommand(pool, { scope, operation: 'account.create', key: randomUUID(), payload: 'M2 cash' },
      client => createAccount(client, scope.workspaceId, { name: 'Cash', kind: 'cash', opening: '0.00' }));
    const groceries = (await categories(pool, scope.workspaceId)).find(item => item.name === 'Groceries');
    assert.ok(groceries);
    const at = '2026-06-15T12:00:00+05:30';
    const csv = 'Type,Amount,Date,Account,Category\nexpense,12.05,' + at + ',Cash,Groceries';
    const mapping = { kind: 'Type', amount: 'Amount', occurredAt: 'Date', account: 'Account', category: 'Category' };
    const review = () => inTransaction(pool, async client => {
      const snapshot = await loadBoundedImportSnapshot(client, scope, { accounts: 1000, categories: 1000, transactions: 5000 });
      assert.ok(snapshot.complete);
      const result = previewImportDecisions(csv, mapping, snapshot.references, snapshot.transactions);
      assert.ok(result.ok);
      return result;
    }, true);
    const first = await review();
    assert.deepEqual(first.possibleDuplicates, []);

    const hold = new Promise<void>(resolve => { releaseWriter = resolve; });
    let ready!: (pid: number) => void;
    let failed!: (error: unknown) => void;
    const locked = new Promise<number>((resolve, reject) => { ready = resolve; failed = reject; });
    const posting = { kind: 'expense' as const, accountId: account.id, categoryId: groceries.id,
      amount: '12.05', occurredAt: at, notes: '' };
    writer = runCommand(pool, { scope, operation: 'transaction.create', key: randomUUID(), payload: posting }, async client => {
      const { rows: [backend] } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const result = await createTransaction(client, scope.workspaceId, posting);
      ready(backend.pid);
      await hold;
      return result;
    });
    void writer.catch(failed);
    const pid = await locked;
    const key = randomUUID();
    const rejected = assert.rejects(() => runCsvImportCommand(pool, scope, key,
      { csv, mapping, revision: first.revision, decisions: [] }, loadBoundedImportSnapshot), { code: 'stale_import_review' });
    importing = rejected;
    void rejected.catch(() => undefined);
    let waited = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const { rows: [lock] } = await pool.query<{ waiting: boolean }>(`SELECT EXISTS (
        SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND $1::int = ANY(pg_blocking_pids(pid))) AS waiting`, [pid]);
      if (lock.waiting) { waited = true; break; }
      await delay(25);
    }
    assert.ok(waited, 'CSV import did not wait for the same workspace advisory lock.');
    releaseWriter();
    await writer;
    await rejected;

    const revised = await review();
    assert.equal(revised.possibleDuplicates[0]?.existingTransactionIds.length, 1);
    const payload = { csv, mapping, revision: revised.revision, decisions: [{ record: 2, action: 'skip' }] };
    const receipt = await runCsvImportCommand(pool, scope, key, payload, loadBoundedImportSnapshot);
    assert.deepEqual(receipt, { posted: [], skippedRecords: [2] });
    assert.deepEqual(await runCsvImportCommand(pool, scope, key, payload, loadBoundedImportSnapshot), receipt);
    const comparison = await readStatementComparison(pool, scope, account.id,
      { cutoffExclusive: '2026-06-16T00:00:00+05:30', statementBalance: '-12.04' });
    assert.deepEqual([comparison.ledgerPaise, comparison.variancePaise], ['-1205', '1']);
  } finally {
    releaseWriter();
    await Promise.allSettled([writer, importing]);
    await pool.end();
  }
});
