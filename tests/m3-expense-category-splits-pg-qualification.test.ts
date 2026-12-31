import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { register, consumeToken } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { createTransaction, voidTransaction } from '../server/ledger.ts';
import { readCategoryReport } from '../server/m2/category-query.ts';
import { readStatementComparison } from '../server/m2/reconciliation-query.ts';
import { setReportingExclusion } from '../server/m2/reporting-exclusions.ts';
import { readBudgets, saveBudget } from '../server/m3/budgets.ts';
import { storeExpenseCategorySplit } from '../server/m3/expense-category-split-storage.ts';
import { migrate } from '../server/migrate.ts';
import { migrationHealth } from '../server/migration-readiness.ts';
import { account, createAccount, createCategory, runCommand, updateCategory } from '../server/model.ts';
import type { Scope } from '../server/model.ts';

test('disposable PostgreSQL qualifies split storage, category reports and monthly budgets together', async () => {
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
    assert.deepEqual(await migrate(pool), []);
    const name = '012_expense_category_splits.sql';
    const sql = (await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
    assert.deepEqual((await pool.query('SELECT checksum FROM expenseer_migrations WHERE name = $1', [name])).rows,
      [{ checksum: createHash('sha256').update(sql).digest('hex') }]);
    assert.equal((await migrationHealth(query => pool.query<{ name: string }>(query))).status, 200);
    const objects = ['expense_category_splits', 'expense_category_allocations', 'expense_category_split_events'];
    const runtime = await pool.query(`SELECT c.relname, EXISTS (
      SELECT 1 FROM aclexplode(c.relacl) acl
      WHERE acl.grantee = 0 OR acl.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'expenseer_preview_runtime')
    ) AS grant_found FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) ORDER BY c.relname`, [objects]);
    assert.deepEqual(runtime.rows, [...objects].sort().map(relname => ({ relname, grant_found: false })));

    async function owner(n: number) {
      const email = 'split-' + randomUUID() + '@example.test';
      const issued = await register(pool, { email, password: randomUUID(), name: 'Fictional split owner ' + n }, true);
      assert.ok(issued.localToken);
      await consumeToken(pool, 'verify', issued.localToken);
      const { rows: [scope] } = await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId", m.user_id AS "userId"
        FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE u.email = $1 AND u.verified_at IS NOT NULL AND m.role = 'owner'`, [email]);
      assert.ok(scope);
      return scope;
    }

    const first = await owner(1);
    const second = await owner(2);
    const firstAccount = await inTransaction(pool, client => createAccount(client, first.workspaceId,
      { name: 'Fictional split cash', kind: 'cash', opening: '75.00' }));
    const secondAccount = await inTransaction(pool, client => createAccount(client, second.workspaceId,
      { name: 'Fictional second cash', kind: 'cash', opening: '20.00' }));
    const makeCategory = (scope: Scope, name: string) => inTransaction(pool,
      client => createCategory(client, scope.workspaceId, { name, kind: 'expense' }));
    const category = await makeCategory(first, 'Fictional split primary');
    const alternative = await makeCategory(first, 'Fictional split secondary');
    const foreign = await makeCategory(second, 'Fictional foreign category');
    const from = '2026-08-01T00:00:00+05:30';
    const to = '2026-09-01T00:00:00+05:30';
    const range = { from, to };
    const month = '2026-08';
    const post = (scope: Scope, accountId: string, categoryId: string, amount: string, occurredAt: string, notes: string) =>
      inTransaction(pool, client => createTransaction(client, scope.workspaceId,
        { kind: 'expense', accountId, categoryId, amount, occurredAt, notes }));
    const split = await post(first, firstAccount.id, category.id, '3.25', from, 'Fictional start split');
    await post(first, firstAccount.id, category.id, '2.00', '2026-08-31T23:59:59+05:30', 'Fictional unsplit August');
    await post(first, firstAccount.id, category.id, '1.00', '2026-07-31T23:59:59+05:30', 'Fictional left boundary');
    await post(first, firstAccount.id, category.id, '7.00', to, 'Fictional right boundary');
    const other = await post(second, secondAccount.id, foreign.id, '9.99', from, 'Fictional foreign expense');
    for (const id of [category.id, alternative.id]) {
      await inTransaction(pool, client => saveBudget(client, first.workspaceId,
        { month, categoryId: id, limit: '10.00', version: null }));
    }
    await inTransaction(pool, client => saveBudget(client, second.workspaceId,
      { month, categoryId: foreign.id, limit: '10.00', version: null }));

    async function finances() {
      const [cash, comparison, ledger] = await Promise.all([
        account(pool, first.workspaceId, firstAccount.id),
        readStatementComparison(pool, first, firstAccount.id, { cutoffExclusive: to, statementBalance: '68.75' }),
        pool.query(`SELECT transaction_id, account_id, signed_paise::text FROM ledger_entries
          WHERE workspace_id = $1 ORDER BY transaction_id, account_id`, [first.workspaceId]),
      ]);
      assert.ok(comparison.ok);
      return { balancePaise: cash.balancePaise, comparison, ledger: ledger.rows };
    }
    const baseline = await finances();
    assert.equal(baseline.balancePaise, '6175');
    assert.equal(baseline.comparison.ledgerPaise, '6875');
    assert.equal(baseline.ledger.length, 4);
    const oldReport = await readCategoryReport(pool, first, range);
    const oldBudget = await readBudgets(pool, first.workspaceId, month);
    const input = { transactionId: split.id, version: split.version, allocations: [
      { categoryId: category.id, amountPaise: '200' }, { categoryId: alternative.id, amountPaise: '125' },
    ] };
    await assert.rejects(storeExpenseCategorySplit(pool, second, randomUUID(), input), { code: 'not_found' });
    await assert.rejects(storeExpenseCategorySplit(pool, first, randomUUID(), { ...input,
      allocations: [input.allocations[0], { categoryId: foreign.id, amountPaise: '125' }] }), { code: 'unavailable_category' });
    const key = randomUUID();
    const receipt = await storeExpenseCategorySplit(pool, first, key, input);
    assert.equal(receipt.version, split.version + 1);
    assert.deepEqual(await storeExpenseCategorySplit(pool, first, key, input), receipt);
    await assert.rejects(storeExpenseCategorySplit(pool, first, randomUUID(), input), { code: 'stale_version' });

    const allocatedRows = async () => (await pool.query(`SELECT category_id, amount_paise::text
      FROM expense_category_allocations WHERE workspace_id = $1 AND transaction_id = $2 ORDER BY category_id`,
    [first.workspaceId, split.id])).rows;
    const retained = await allocatedRows();
    assert.equal(retained.length, 2);
    await assert.rejects(inTransaction(pool, async client => {
      await client.query(`UPDATE expense_category_allocations SET amount_paise = amount_paise + 1
        WHERE workspace_id = $1 AND transaction_id = $2 AND category_id = $3`, [first.workspaceId, split.id, alternative.id]);
    }), { code: '23514' });
    assert.deepEqual(await allocatedRows(), retained);
    await assert.rejects(pool.query('UPDATE transactions SET amount_paise = amount_paise + 1 WHERE workspace_id = $1 AND id = $2',
      [first.workspaceId, split.id]), { code: '23503' });

    const groups = (report: Awaited<ReturnType<typeof readCategoryReport>>) =>
      Object.fromEntries(report.groups.map(item => [item.categoryId, [item.amountPaise, item.count]]));
    const budgets = async (scope: Scope) => Object.fromEntries((await readBudgets(pool, scope.workspaceId, month, true)).items
      .map(row => [row.categoryId, [row.spentPaise, row.archived]]));
    const splitReport = await readCategoryReport(pool, first, range, true, true);
    assert.equal(splitReport.expensesPaise, '525');
    assert.deepEqual(groups(splitReport), { [category.id]: ['400', 2], [alternative.id]: ['125', 1] });
    assert.deepEqual(await budgets(first), { [category.id]: ['400', false], [alternative.id]: ['125', false] });
    assert.deepEqual(groups(await readCategoryReport(pool, second, range, true, true)), { [foreign.id]: ['999', 1] });
    assert.deepEqual(await budgets(second), { [foreign.id]: ['999', false] });
    await assert.rejects(readStatementComparison(pool, second, firstAccount.id,
      { cutoffExclusive: to, statementBalance: '0' }), { code: 'not_found' });
    assert.deepEqual(await readCategoryReport(pool, first, range), oldReport);
    assert.deepEqual(await readBudgets(pool, first.workspaceId, month), oldBudget);
    assert.deepEqual(await finances(), baseline);

    await inTransaction(pool, client => updateCategory(client, first.workspaceId, alternative.id,
      { version: alternative.version, archived: true }));
    assert.deepEqual(groups(await readCategoryReport(pool, first, range, true, true)), groups(splitReport));
    assert.deepEqual(await budgets(first), { [category.id]: ['400', false], [alternative.id]: ['125', true] });
    const exclude = { excluded: true, version: receipt.version };
    const exclusion = await runCommand(pool, { scope: first, operation: 'transaction.reporting-exclusion', key: randomUUID(),
      payload: { transactionId: split.id, ...exclude } }, client => setReportingExclusion(client, first, split.id, exclude));
    const omitted = await readCategoryReport(pool, first, range, true, true);
    assert.equal(omitted.expensesPaise, '200');
    assert.deepEqual(groups(omitted), { [category.id]: ['200', 1] });
    assert.ok('reportingExclusions' in omitted);
    assert.deepEqual(omitted.reportingExclusions, { count: 1, amountPaise: '325' });
    assert.deepEqual(await budgets(first), { [category.id]: ['400', false], [alternative.id]: ['125', true] });
    assert.deepEqual(await finances(), baseline);

    const voided = await inTransaction(pool, client => voidTransaction(client, first.workspaceId, split.id, exclusion.version));
    assert.ok(voided.voidedAt);
    assert.equal((await pool.query('SELECT voided_at IS NOT NULL AS voided FROM transactions WHERE workspace_id = $1 AND id = $2',
      [first.workspaceId, split.id])).rows[0].voided, true);
    assert.deepEqual(await allocatedRows(), retained);
    const after = await readCategoryReport(pool, first, range, true, true);
    assert.equal(after.expensesPaise, '200');
    assert.ok('reportingExclusions' in after);
    assert.deepEqual(after.reportingExclusions, { count: 0, amountPaise: '0' });
    assert.deepEqual(await budgets(first), { [category.id]: ['200', false], [alternative.id]: ['0', true] });
    const final = await finances();
    assert.equal(final.balancePaise, '6500');
    assert.equal(final.comparison.ledgerPaise, '7200');
    assert.equal(final.ledger.length, 3);
    assert.equal(final.ledger.some(row => row.transaction_id === split.id), false);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM expense_category_splits WHERE transaction_id = $1', [other.id])).rows[0].count, 0);
  } finally {
    await pool.end();
  }
});
