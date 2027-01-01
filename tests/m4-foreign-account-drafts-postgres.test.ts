import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { register, consumeToken } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { dashboard, createTransaction } from '../server/ledger.ts';
import { readPersonalCsv } from '../server/m2/personal-export.ts';
import { readPersonalXlsx } from '../server/m3/personal-xlsx.ts';
import { foreignAccountDrafts } from '../server/m4/foreign-account-drafts.ts';
import { migrate } from '../server/migrate.ts';
import { migrationNames, migrationHealth } from '../server/migration-readiness.ts';
import { createAccount, createCategory } from '../server/model.ts';
import type { Scope } from '../server/model.ts';

test('fixture-only foreign account draft storage, precise denomination, owner boundaries and untouched INR ledger', async () => {
  assert.equal(process.env.CI, 'true');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.GITHUB_REF, 'refs/heads/m4-foreign-account-draft-qualification');
  assert.equal(process.env.GITHUB_REF_TYPE, 'branch');
  assert.equal(process.env.EXPENSEER_CI_M4_FOREIGN_DRAFTS, '1');
  const url = localDatabaseUrl(process.env.TEST_DATABASE_URL, 'expenseer_test');
  const target = new URL(url);
  assert.equal(target.hostname, '127.0.0.1');
  assert.equal(target.port, '55432');
  assert.equal(target.username, 'expenseer_test');
  assert.match(target.password, /^[A-F0-9]{48}$/);
  const pool = database(url);
  try {
    const identity = await pool.query(`SELECT current_database() AS database, current_user AS role,
      host(inet_server_addr()) AS host, inet_server_port() AS port,
      has_database_privilege(current_user, 'expenseer_dev', 'CONNECT') AS dev_connect`);
    assert.deepEqual(identity.rows, [{ database: 'expenseer_test', role: 'expenseer_test', host: '127.0.0.1', port: 55432, dev_connect: false }]);
    const migrations = await migrationNames();
    assert.equal(migrations.length, 12);
    assert.deepEqual(await migrate(pool), migrations);
    assert.equal((await migrationHealth(query => pool.query<{ name: string }>(query))).status, 200);
    assert.equal((await pool.query("SELECT to_regnamespace('expenseer_m4_fixture') AS fixture")).rows[0].fixture, null);

    // Retained fixture SQL is explicitly separate from ordinary migrations.
    const ddl = await readFile(new URL('../server/m4/foreign-account-draft-fixture.sql', import.meta.url), 'utf8');
    await inTransaction(pool, async client => { await client.query(ddl); });
    assert.deepEqual(await migrate(pool), []);
    await pool.query("INSERT INTO expenseer_m4_fixture.currency_units (code, minor_digits) VALUES ('QAA',0), ('QAB',2), ('QAC',3)");
    const permissions = await pool.query(`SELECT count(*)::int AS count FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) acl
      WHERE c.relnamespace = 'expenseer_m4_fixture'::regnamespace AND acl.grantee = 0`);
    assert.equal(permissions.rows[0].count, 0);

    async function owner(n: number): Promise<Scope> {
      const email = 'm4-foreign-draft-' + randomUUID() + '@example.test';
      const issued = await register(pool, { email, password: randomUUID(), name: 'Fictional M4 owner ' + n }, true);
      assert.ok(issued.localToken);
      await consumeToken(pool, 'verify', issued.localToken);
      const { rows: [scope] } = await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId", m.user_id AS "userId"
        FROM public.memberships m JOIN public.users u ON u.id = m.user_id
        WHERE u.email = $1 AND u.verified_at IS NOT NULL AND m.role = 'owner'`, [email]);
      assert.ok(scope);
      return scope;
    }
    const first = await owner(1);
    const second = await owner(2);
    const cash = await inTransaction(pool, client => createAccount(client, first.workspaceId,
      { name: 'Fictional INR cash', kind: 'cash', opening: '75.00' }));
    const cat = await inTransaction(pool, client => createCategory(client, first.workspaceId, { name: 'Fictional INR expense', kind: 'expense' }));
    await inTransaction(pool, client => createTransaction(client, first.workspaceId,
      { kind: 'expense', accountId: cash.id, categoryId: cat.id, amount: '2.05', occurredAt: '2026-08-01T00:00:00+05:30', notes: 'Fictional INR item' }));
    const before = await dashboard(pool, first.workspaceId, '2026-08');
    const beforeCsv = await readPersonalCsv(pool, first);
    const beforeXlsx = await readPersonalXlsx(pool, first);
    assert.equal(before.netBalancePaise, '7295');

    const drafts = foreignAccountDrafts(pool);
    const input = (name: string, currencyCode: string, openingAmount: string) =>
      ({ id: randomUUID(), name, currencyCode, openingAmount, kind: 'cash' });
    const a = await drafts.create(first, input('Fictional whole unit', 'QAA', '9000000000000000'));
    const b = await drafts.create(first, input('Fictional two digits', 'QAB', '-0.01'));
    const c = await drafts.create(first, input('Fictional three digits', 'QAC', '12.345'));
    const other = await drafts.create(second, input('Fictional three digits', 'QAC', '7.123'));
    assert.deepEqual([a, b, c].map(row => [row.currencyCode, row.minorDigits, row.openingMinor, row.openingAmount, row.draftOnly]),
      [['QAA', 0, '9000000000000000', '9000000000000000', true], ['QAB', 2, '-1', '-0.01', true], ['QAC', 3, '12345', '12.345', true]]);
    assert.deepEqual(await drafts.list(first), [a, b, c]);
    assert.deepEqual(await drafts.list(second), [other]);
    assert.deepEqual(await drafts.read(first, a.id), a);
    await assert.rejects(drafts.read(second, a.id), { code: 'not_found' });
    await assert.rejects(drafts.list({ workspaceId: first.workspaceId, userId: second.userId }), { code: 'not_found' });
    await assert.rejects(drafts.create({ workspaceId: first.workspaceId, userId: second.userId }, input('Fictional mismatch', 'QAA', '1')), { code: 'not_found' });
    await assert.rejects(drafts.create(first, input('Fictional unknown', 'QZZ', '1')), { code: 'unsupported_fixture_currency' });
    await assert.rejects(drafts.create(first, input('Fictional precision', 'QAA', '1.1')), { code: 'invalid_input' });
    await assert.rejects(drafts.create(first, input('Fictional overbound', 'QAB', '90000000000000.01')), { code: 'invalid_input' });
    await assert.rejects(drafts.create(first, input('Fictional whole unit', 'QAA', '1')), { code: '23505' });

    const directInsert = (ownerId: string, code: string, digits: number, minor: string) =>
      pool.query(`INSERT INTO expenseer_m4_fixture.foreign_account_drafts
        (workspace_id, owner_user_id, id, name, kind, currency_code, minor_digits, opening_minor)
        VALUES ($1,$2,$3,'Fictional direct constraint','cash',$4,$5,$6)`,
      [first.workspaceId, ownerId, randomUUID(), code, digits, minor]);
    await assert.rejects(directInsert(second.userId, 'QAA', 0, '1'), { code: '23503' });
    await assert.rejects(directInsert(first.userId, 'QAA', 3, '1'), { code: '23503' });
    await assert.rejects(directInsert(first.userId, 'QAA', 0, '9000000000000001'), { code: '23514' });
    await assert.rejects(pool.query("INSERT INTO expenseer_m4_fixture.currency_units VALUES ('INR',2)"), { code: '23514' });
    await assert.rejects(inTransaction(pool, client => createTransaction(client, first.workspaceId,
      { kind: 'expense', accountId: a.id, categoryId: cat.id, amount: '1.00', occurredAt: '2026-08-02T00:00:00+05:30', notes: 'Fictional denied draft posting' })),
    { code: 'not_found' });
    assert.deepEqual(await drafts.list(first), [a, b, c]);
    assert.deepEqual(await dashboard(pool, first.workspaceId, '2026-08'), before);
    assert.equal(await readPersonalCsv(pool, first), beforeCsv);
    assert.deepEqual(await readPersonalXlsx(pool, first), beforeXlsx);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM public.accounts WHERE workspace_id = $1", [first.workspaceId])).rows[0].count, 1);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM public.ledger_entries WHERE workspace_id = $1", [first.workspaceId])).rows[0].count, 1);
    // Exact bounded list and creation; direct fixture overflow emits no partial list.
    await pool.query(`INSERT INTO expenseer_m4_fixture.foreign_account_drafts
      (workspace_id, owner_user_id, id, name, kind, currency_code, minor_digits, opening_minor)
      SELECT $1,$2,gen_random_uuid(),'Fictional limit ' || n,'cash','QAA',0,0 FROM generate_series(1,99) n`,
    [second.workspaceId, second.userId]);
    assert.equal((await drafts.list(second)).length, 100);
    await assert.rejects(drafts.create(second, input('Fictional too many', 'QAA', '1')), { code: 'draft_bound_exceeded' });
    await pool.query(`INSERT INTO expenseer_m4_fixture.foreign_account_drafts
      (workspace_id, owner_user_id, id, name, kind, currency_code, minor_digits, opening_minor)
      VALUES ($1,$2,gen_random_uuid(),'Fictional overflow','cash','QAA',0,0)`, [second.workspaceId, second.userId]);
    await assert.rejects(drafts.list(second), { code: 'draft_bound_exceeded' });
    assert.deepEqual(await drafts.list(first), [a,b,c]);
    // The constructor and operations fail closed outside the strict fixture process.
    delete process.env.EXPENSEER_CI_M4_FOREIGN_DRAFTS;
    try {
      assert.throws(() => foreignAccountDrafts(pool), /rehearsal is unavailable/);
      await assert.rejects(drafts.list(first), /rehearsal is unavailable/);
    } finally { process.env.EXPENSEER_CI_M4_FOREIGN_DRAFTS = '1'; }
  } finally { await pool.end(); }
});
