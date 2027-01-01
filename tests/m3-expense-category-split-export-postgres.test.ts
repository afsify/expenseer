import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { consumeToken, register } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { HttpError } from '../server/error.ts';
import { createTransaction, voidTransaction } from '../server/ledger.ts';
import { formatSplitHistoryCsv, readSplitHistoryExport } from '../server/m3/expense-category-split-export.ts';
import { setReportingExclusion } from '../server/m2/reporting-exclusions.ts';
import { expenseCategorySplitService } from '../server/m3/expense-category-split-service.ts';
import { createAccount, createCategory, runCommand } from '../server/model.ts';
import type { Scope } from '../server/model.ts';

const code = (expected: string) => (error: unknown) => error instanceof HttpError && error.code === expected;

test('disposable PostgreSQL exports split expenses once with exact allocations and owner filters', async () => {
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
    const other = await inTransaction(pool, client => createCategory(client, workspaceId, { name: '=Fictional travel', kind: 'expense' }));
    const posting = { kind: 'expense' as const, accountId: account.id, categoryId: category.id,
      amount: '10.00', occurredAt: '2026-06-17T12:00:00+05:30', notes: 'Original' };
    const source = await inTransaction(pool, client => createTransaction(client, workspaceId, posting));

    const splits = expenseCategorySplitService(pool, { hosted: false, localTest: true, enabled: true });
    const allocations = [{ categoryId: category.id, amountPaise: '701' }, { categoryId: other.id, amountPaise: '299' }];
    const split = await splits.replace(scope, randomUUID(), { transactionId: source.id, version: source.version, allocations });
    const exclude = { excluded: true, version: split.version };
    const exclusion = await runCommand(pool, { scope, operation: 'transaction.reporting-exclusion', key: randomUUID(),
      payload: exclude }, client => setReportingExclusion(client, scope, source.id, exclude));
    const ordinary = await inTransaction(pool, client => createTransaction(client, workspaceId,
      { ...posting, occurredAt: '2026-06-18T12:00:00+05:30', categoryId: other.id, amount: '1.50' }));
    const filters = { limit: 2, from: '2026-06-17T00:00:00+05:30', to: '2026-06-18T00:00:00+05:30' };
    const page = await readSplitHistoryExport(pool, scope, filters);
    assert.equal(page.format, 'expenseer-split-history-v1');
    assert.deepEqual(page.items.map(item => item.id), [source.id]);
    const [item] = page.items;
    assert.equal(item.amountPaise, '1000');
    assert.equal(item.reportingExcluded, true);
    assert.equal(item.allocations.reduce((total, line) => total + BigInt(line.amountPaise), 0n), 1000n);
    assert.deepEqual(item.allocations.map(line => line.categoryName).sort(), ['=Fictional travel', 'Fictional food']);
    const csv = formatSplitHistoryCsv(page);
    assert.equal(csv.split(source.id).length - 1, 1);
    assert.equal((await readSplitHistoryExport(pool, scope, { limit: 1 })).items[0].id, ordinary.id);
    const foreignEmail = 'foreign-export-' + randomUUID() + '@example.test';
    const stranger = await register(pool, { email: foreignEmail,
      password: randomUUID(), name: 'Fictional second owner' }, true);
    assert.ok(stranger.localToken);
    await consumeToken(pool, 'verify', stranger.localToken);
    const { rows: [otherOwner] } = await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId", m.user_id AS "userId"
      FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1 AND m.role = 'owner'`, [foreignEmail]);
    assert.ok(otherOwner);
    assert.deepEqual((await readSplitHistoryExport(pool, otherOwner, { limit: 2 })).items, []);
    await assert.rejects(readSplitHistoryExport(pool, { ...scope, userId: otherOwner.userId }, filters), code('not_found'));
    await inTransaction(pool, client => voidTransaction(client, workspaceId, source.id, exclusion.version));
    assert.deepEqual((await readSplitHistoryExport(pool, scope, filters)).items, []);
    const [voided] = (await readSplitHistoryExport(pool, scope, { ...filters, includeVoided: true })).items;
    assert.ok(voided.voidedAt);
    assert.deepEqual(voided.allocations, item.allocations);
    assert.equal(voided.reportingExcluded, true);
  } finally {
    await pool.end();
  }
});
