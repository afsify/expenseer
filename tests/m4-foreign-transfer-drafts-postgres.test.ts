import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { register, consumeToken } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import type { PoolClient } from 'pg';
import { dashboard, createTransaction } from '../server/ledger.ts';
import { readPersonalCsv } from '../server/m2/personal-export.ts';
import { readPersonalXlsx } from '../server/m3/personal-xlsx.ts';
import { foreignAccountDrafts } from '../server/m4/foreign-account-drafts.ts';
import { foreignTransferDrafts } from '../server/m4/foreign-transfer-drafts.ts';
import { migrate } from '../server/migrate.ts';
import { migrationNames, migrationHealth } from '../server/migration-readiness.ts';
import { createAccount, createCategory } from '../server/model.ts';
import type { Scope } from '../server/model.ts';

test('disposable paired foreign transfer drafts preserve exact separate currencies, ownership, atomic replay and INR exports', async () => {
  assert.equal(process.env.CI, 'true');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.GITHUB_REF, 'refs/heads/m4-foreign-transfer-qualification');
  assert.equal(process.env.GITHUB_REF_TYPE, 'branch');
  assert.equal(process.env.EXPENSEER_CI_M4_FOREIGN_DRAFTS, '1');
  assert.equal(process.env.EXPENSEER_CI_M4_FOREIGN_TRANSFERS, '1');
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
    assert.equal((await pool.query("SELECT to_regnamespace('expenseer_m4_fixture') AS fixture")).rows[0].fixture, null);
    for (const name of ['foreign-account-draft-fixture.sql', 'foreign-transfer-draft-fixture.sql']) {
      const ddl = await readFile(new URL('../server/m4/' + name, import.meta.url), 'utf8');
      await inTransaction(pool, async client => { await client.query(ddl); });
    }
    assert.deepEqual(await migrate(pool), []);
    assert.equal((await migrationHealth(query => pool.query<{ name: string }>(query))).status, 200);
    await pool.query("INSERT INTO expenseer_m4_fixture.currency_units (code, minor_digits) VALUES ('QAA',0), ('QAB',2), ('QAC',3)");
    const privileges = await pool.query(`SELECT count(*)::int AS count FROM pg_class c
      CROSS JOIN LATERAL aclexplode(c.relacl) acl
      WHERE c.relnamespace = 'expenseer_m4_fixture'::regnamespace AND acl.grantee = 0`);
    assert.equal(privileges.rows[0].count, 0);
    async function owner(n: number): Promise<Scope> {
      const email = 'm4-paired-draft-' + randomUUID() + '@example.test';
      const issued = await register(pool, { email, password: randomUUID(), name: 'Fictional M4 paired owner ' + n }, true);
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
    const csv = await readPersonalCsv(pool, first);
    const xlsx = await readPersonalXlsx(pool, first);
    assert.equal(before.netBalancePaise, '7295');

    const accounts = foreignAccountDrafts(pool);
    const transfers = foreignTransferDrafts(pool);
    const draft = (scope: Scope, name: string, currencyCode: string, openingAmount: string) =>
      accounts.create(scope, { id: randomUUID(), name, currencyCode, openingAmount, kind: 'cash' });
    const a = await draft(first, 'Fictional whole unit', 'QAA', '100');
    const b = await draft(first, 'Fictional two digits', 'QAB', '10.00');
    const c = await draft(first, 'Fictional three digits', 'QAC', '1.000');
    const same = await draft(first, 'Fictional second whole unit', 'QAA', '0');
    const foreign = await draft(second, 'Fictional other owner', 'QAB', '50.00');
    const inputs = { id: randomUUID(), sourceId: a.id, targetId: b.id, sourceAmount: '1',
      rateTargetMajorPerSourceMajor: '0.005', confirmedTargetAmount: '0.01' };
    const [receipt, replay] = await Promise.all([transfers.record(first, inputs), transfers.record(first, inputs)]);
    assert.deepEqual(receipt, { id: inputs.id, sourceId: a.id, targetId: b.id, sourceCurrency: 'QAA', targetCurrency: 'QAB',
      sourceDigits: 0, targetDigits: 2, debitMinor: '-1', creditMinor: '1',
      rateTargetMajorPerSourceMajor: '0.005', rounded: true, draftOnly: true });
    assert.deepEqual(replay, receipt);
    assert.deepEqual(await transfers.read(first, inputs.id), receipt);
    await assert.rejects(transfers.record(first, { ...inputs, sourceAmount: '2', rateTargetMajorPerSourceMajor: '0.01', confirmedTargetAmount: '0.02' }), { code: 'idempotency_mismatch' });
    await assert.rejects(transfers.record(first, { ...inputs, id: randomUUID(), targetId: foreign.id }), { code: 'not_found' });
    await assert.rejects(transfers.record(second, inputs), { code: 'not_found' });
    await assert.rejects(transfers.read(second, inputs.id), { code: 'not_found' });
    await assert.rejects(transfers.project({ workspaceId: first.workspaceId, userId: second.userId }), { code: 'not_found' });
    await assert.rejects(transfers.record(first, { ...inputs, id: randomUUID(), targetId: same.id }), { code: 'currency_mismatch' });
    await assert.rejects(transfers.record(first, { ...inputs, id: randomUUID(), targetId: a.id }), { code: 'invalid_input' });
    await assert.rejects(transfers.record(first, { ...inputs, id: randomUUID(), targetId: cash.id }), { code: 'not_found' });
    await assert.rejects(transfers.record(first, { ...inputs, id: randomUUID(), confirmedTargetAmount: '0.02' }), { code: 'invalid_fx_quote' });
    await assert.rejects(transfers.record(first, { ...inputs, id: randomUUID(), rateTargetMajorPerSourceMajor: '0.0049', confirmedTargetAmount: '0.00' }), { code: 'invalid_fx_quote' });
    await assert.rejects(transfers.record(first, { ...inputs, id: randomUUID(), sourceAmount: '9000000000000000',
      rateTargetMajorPerSourceMajor: '1', confirmedTargetAmount: '9000000000000000' }), { code: 'invalid_fx_quote' });

    const secondInput = { id: randomUUID(), sourceId: b.id, targetId: c.id, sourceAmount: '0.20',
      rateTargetMajorPerSourceMajor: '2.5', confirmedTargetAmount: '0.500' };
    const secondPair = await transfers.record(first, secondInput);
    assert.deepEqual([secondPair.debitMinor, secondPair.creditMinor, secondPair.rounded], ['-20', '500', false]);
    const projections = await transfers.project(first);
    const byAccount = Object.fromEntries(projections.map(row => [row.id, [row.currencyCode, row.minorDigits, row.openingMinor, row.projectedMinor, row.draftOnly]]));
    assert.deepEqual(byAccount, {
      [a.id]: ['QAA', 0, '100', '99', true], [same.id]: ['QAA', 0, '0', '0', true],
      [b.id]: ['QAB', 2, '1000', '981', true], [c.id]: ['QAC', 3, '1000', '1500', true],
    });
    assert.deepEqual(await transfers.project(second), [{ id: foreign.id, currencyCode: 'QAB', minorDigits: 2,
      openingMinor: '5000', projectedMinor: '5000', draftOnly: true }]);
    const legs = async () => (await pool.query(`SELECT transfer_id, account_id, currency_code, minor_digits, signed_minor::text
      FROM expenseer_m4_fixture.foreign_transfer_draft_legs WHERE workspace_id=$1 ORDER BY transfer_id, account_id`, [first.workspaceId])).rows;
    const baselineLegs = await legs();
    assert.equal(baselineLegs.length, 4);
    assert.deepEqual(baselineLegs.filter(row => row.transfer_id === receipt.id).map(row => [row.account_id, row.currency_code, row.signed_minor]).sort(),
      [[a.id, 'QAA', '-1'], [b.id, 'QAB', '1']].sort());
    const insert = (client: PoolClient, overrides: Partial<{ targetId: string; targetCurrency: string; credit: string; rounded: boolean; rate: string }> = {}) =>
      client.query(`INSERT INTO expenseer_m4_fixture.foreign_transfer_drafts
        (workspace_id,owner_user_id,id,source_id,target_id,source_currency,target_currency,source_digits,target_digits,debit_minor,credit_minor,rate_target_per_source,rounded)
        VALUES ($1,$2,$3,$4,$5,'QAA',$6,0,2,-1,$7,$8,$9)`,
      [first.workspaceId, first.userId, randomUUID(), a.id, overrides.targetId ?? b.id, overrides.targetCurrency ?? 'QAB',
        overrides.credit ?? '1', overrides.rate ?? '0.005', overrides.rounded ?? true]);
    await assert.rejects(inTransaction(pool, client => insert(client, { credit: '2' })), { code: '23514' });
    await assert.rejects(inTransaction(pool, client => insert(client, { credit: '0' })), { code: '23514' });
    await assert.rejects(inTransaction(pool, client => insert(client, { credit: '1', rate: '0.015' })), { code: '23514' });
    await assert.rejects(inTransaction(pool, client => insert(client, { rounded: false })), { code: '23514' });
    await assert.rejects(inTransaction(pool, client => insert(client, { rate: '0' })), { code: '23514' });
    await assert.rejects(inTransaction(pool, client => insert(client, { targetId: foreign.id })), { code: '23503' });
    await assert.rejects(inTransaction(pool, client => insert(client, { targetCurrency: 'QAC' })), { code: '23503' });
    await assert.rejects(inTransaction(pool, async client => {
      await insert(client);
      throw new Error('Fictional rollback after atomic pair insertion.');
    }), /Fictional rollback/);
    assert.deepEqual(await legs(), baselineLegs);
    assert.deepEqual(await transfers.project(first), projections);
    assert.deepEqual(await dashboard(pool, first.workspaceId, '2026-08'), before);
    assert.equal(await readPersonalCsv(pool, first), csv);
    assert.deepEqual(await readPersonalXlsx(pool, first), xlsx);
    assert.equal((await pool.query("SELECT count(*)::int AS count FROM public.ledger_entries WHERE workspace_id=$1", [first.workspaceId])).rows[0].count, 1);

    delete process.env.EXPENSEER_CI_M4_FOREIGN_TRANSFERS;
    try {
      assert.throws(() => foreignTransferDrafts(pool), /rehearsal is unavailable/);
      await assert.rejects(transfers.project(first), /rehearsal is unavailable/);
    } finally { process.env.EXPENSEER_CI_M4_FOREIGN_TRANSFERS = '1'; }
  } finally { await pool.end(); }
});
