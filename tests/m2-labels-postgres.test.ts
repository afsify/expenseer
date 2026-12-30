import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { register } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database } from '../server/db.ts';
import { createTransaction, voidTransaction } from '../server/ledger.ts';
import { assignmentInput, createLabel, labelInput, readTransactionLabels, setTransactionLabel } from '../server/m2/labels.ts';
import { categories, createAccount, runCommand } from '../server/model.ts';
import { readPersonalCsv } from '../server/m2/personal-export.ts';
import type { Scope } from '../server/model.ts';

test('label contracts trim the name and reject invalid lengths, control characters and scope fields', () => {
  assert.deepEqual(labelInput.parse({ name: '  Fictional travel  ' }), { name: 'Fictional travel' });
  for (const name of ['', 'x'.repeat(41), 'inside\tlabel', 'inside\u0085label']) {
    assert.equal(labelInput.safeParse({ name }).success, false);
  }
  assert.equal(assignmentInput.safeParse({ labelId: randomUUID(), attached: true, version: 1, workspaceId: randomUUID() }).success, false);
});

test('isolated PostgreSQL enforces label scope, version checks, receipt replay and voided protection', async () => {
  assert.ok(process.env.CI === 'true' && process.env.GITHUB_ACTIONS === 'true'
    && process.env.EXPENSEER_CI_M2_DISPOSABLE === '1', 'Run only in the disposable GitHub Actions fixture.');
  const url = localDatabaseUrl(process.env.TEST_DATABASE_URL, 'expenseer_test');
  assert.equal(new URL(url).port, '55432');
  assert.equal(new URL(url).username, 'expenseer_test');
  const pool = database(url);
  try {
    const identity = await pool.query(`SELECT current_database() AS database, current_user AS role,
      host(inet_server_addr()) AS host, inet_server_port() AS port`);
    assert.deepEqual(identity.rows, [{ database: 'expenseer_test', role: 'expenseer_test', host: '127.0.0.1', port: 55432 }]);
    async function owner() {
      const email = 'labels-' + randomUUID() + '@example.test';
      await register(pool, { name: 'Fictional label owner', email, password: randomUUID() }, false);
      const { rows: [scope] } = await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId", m.user_id AS "userId"
        FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1`, [email]);
      assert.ok(scope);
      return scope;
    }
    const first = await owner();
    const second = await owner();
    const draft = { name: 'Fictional Cash', kind: 'cash' as const, opening: '0' };
    const account = await runCommand(pool, { scope: first, operation: 'account.create', key: randomUUID(), payload: draft },
      client => createAccount(client, first.workspaceId, draft));
    const category = (await categories(pool, first.workspaceId)).find(item => item.name === 'Groceries');
    assert.ok(category);
    const posting = { kind: 'expense' as const, accountId: account.id, categoryId: category.id, amount: '1.01',
      occurredAt: '2026-06-01T12:00:00+05:30', notes: '' };
    const transaction = await runCommand(pool, { scope: first, operation: 'transaction.create', key: randomUUID(), payload: posting },
      client => createTransaction(client, first.workspaceId, posting));
    function label(scope: Scope, name: string) {
      return runCommand(pool, { scope, operation: 'label.create', key: randomUUID(), payload: { name } },
        client => createLabel(client, scope.workspaceId, name));
    }
    const local = await label(first, 'Travel');
    const foreign = await label(second, 'Travel');
    await assert.rejects(label(first, 'TRAVEL'), { code: '23505' });

    function assign(scope: Scope, labelId: string, attached: boolean, version: number, key = randomUUID()) {
      const input = { labelId, attached, version };
      return runCommand(pool, { scope, operation: 'transaction.label', key, payload: { transactionId: transaction.id, ...input } },
        client => setTransactionLabel(client, scope.workspaceId, transaction.id, input));
    }
    await assert.rejects(assign(first, foreign.id, true, 1), { code: 'not_found' });
    await assert.rejects(assign(second, foreign.id, true, 1), { code: 'not_found' });
    await assert.rejects(readTransactionLabels(pool, second.workspaceId, transaction.id), { code: 'not_found' });
    const key = randomUUID();
    const initial = await assign(first, local.id, true, 1, key);
    assert.deepEqual(initial, { version: 2, voided: false, labels: [{ ...local, attached: true }] });
    assert.deepEqual(await assign(first, local.id, true, 1, key), initial);
    const firstCsv = await readPersonalCsv(pool, first);
    assert.ok(firstCsv.includes(account.id) && firstCsv.includes(transaction.id) && firstCsv.includes('"1.01"'));
    assert.ok(!firstCsv.includes(local.id) && !firstCsv.includes(foreign.id));
    const secondCsv = await readPersonalCsv(pool, second);
    assert.ok(!secondCsv.includes(account.id) && !secondCsv.includes(transaction.id));
    await assert.rejects(assign(first, local.id, false, 1), { code: 'stale_version' });
    assert.equal((await assign(first, local.id, false, 2)).version, 3);
    assert.deepEqual((await readTransactionLabels(pool, first.workspaceId, transaction.id)).labels, [{ ...local, attached: false }]);
    const voided = await runCommand(pool, { scope: first, operation: 'transaction.void', key: randomUUID(), payload: transaction.id },
      client => voidTransaction(client, first.workspaceId, transaction.id, 3));
    await assert.rejects(assign(first, local.id, true, voided.version), { code: 'already_voided' });
  } finally {
    await pool.end();
  }
});
