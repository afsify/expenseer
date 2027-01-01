import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import { formatPersonalCsv, readPersonalCsv } from '../server/m2/personal-export.ts';

const id = (number: number) => 'aaaaaaaa-0000-4000-8000-' + String(number).padStart(12, '0');
const workspaceId = id(1);
const scope = { workspaceId, userId: id(2) };
const at = '2026-06-01T00:00:00.000Z';
const account = { id: id(3), name: ' \t＝2+2', kind: 'cash' as const, currency: 'INR' as const,
  openingPaise: '-1', balancePaise: '-9000000000000001', archivedAt: at, hasHistory: true, version: 1 };
const category = { id: id(4), name: 'Fictional, "travel"', kind: 'expense' as const, archivedAt: null, version: 1 };
const transaction = { id: id(5), accountId: account.id, categoryId: category.id, destinationId: null,
  accountName: account.name, categoryName: category.name, destinationName: null, kind: 'expense' as const,
  amountPaise: '9000000000000000', occurredAt: at, voidedAt: at, notes: '\tFictional\r\n"memo"', version: 2 };
const snapshot = { complete: true as const, workspaceId, references: { accounts: [account], categories: [category] },
  transactions: [transaction] };

test('exports linked archived and voided records with exact money, CSV escaping, UTF-8 BOM and safe text', () => {
  const csv = formatPersonalCsv(snapshot);
  assert.ok(csv.startsWith('\uFEFFrecord_type,id,name,'));
  assert.ok(csv.endsWith('\r\n'));
  assert.ok(csv.includes('"account","' + account.id + '","\' \t＝2+2","cash","INR","-0.01","-90000000000000.01"'));
  assert.ok(csv.includes('"category","' + category.id + '","Fictional, ""travel"""'));
  assert.ok(csv.includes('"' + account.id + '","","' + category.id + '","90000000000000.00","' + at + '","' + at + '",'));
  assert.ok(csv.includes('"\'\tFictional\r\n""memo"""'));
  assert.ok(!csv.includes(workspaceId));
  assert.ok(!csv.includes(scope.userId));
  for (const notes of ['=2+2', '+2', '-2', '@fictional', '\nfictional', '\u200b=2+2']) {
    assert.ok(formatPersonalCsv({ ...snapshot, transactions: [{ ...transaction, notes }] }).includes('"\'' + notes + '"'));
  }
});

function fixture(envelope: unknown, currencyState: 'absent' | 'empty' | 'present' | 'error' = 'absent') {
  const events: string[] = [];
  const pool = { async connect() {
    return {
      async query(sql: string, params?: unknown[]) {
        if (sql === 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' || sql === 'COMMIT' || sql === 'ROLLBACK') {
          events.push(sql);
          return { rows: [] };
        }
        if (sql.includes("pg_catalog.to_regclass('expenseer_debt_fixture.debts')")) {
          events.push('debt-schema'); return { rows: [{ debts: false, repayments: false }] };
        }
        if (sql.includes("pg_catalog.to_regclass('expenseer_investment_fixture.holdings')")) {
          events.push('investment-schema'); return { rows: [{ holdings: false, valuations: false }] };
        }
        if (sql.includes("pg_catalog.to_regclass('expenseer_card_fixture.statements')")) {
          events.push('card-schema'); return { rows: [{ statements: false, credits: false }] };
        }
        if (sql.includes("pg_catalog.to_regclass('public.foreign_currency_accounts')")) {
          events.push('currency-schema'); return { rows: [{ present: currencyState !== 'absent' }] };
        }
        if (sql.includes('SELECT EXISTS (SELECT 1 FROM public.foreign_currency_accounts')) {
          assert.deepEqual(params, [workspaceId]);
          events.push('currency-records');
          if (currencyState === 'error') throw new Error('Read denied');
          return { rows: [{ present: currencyState === 'present' }] };
        }
        assert.equal((sql.match(/WHERE workspace_id = \$1::uuid/g) ?? []).length, 3);
        assert.deepEqual(params, [workspaceId, 1001, 1001, 5001]);
        events.push('snapshot');
        return { rows: [envelope] };
      },
      release() { events.push('release'); },
    };
  } } as unknown as Pool;
  return { events, pool };
}

const empty = { workspaceId, accounts: [], categories: [], transactions: [] };
const begin = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';

test('returns a header-only file for an empty workspace and never exposes incomplete or foreign results', async () => {
  const valid = fixture(empty);
  assert.equal((await readPersonalCsv(valid.pool, scope)).split('\r\n').length, 2);
  assert.deepEqual(valid.events, [begin, 'debt-schema', 'investment-schema', 'card-schema', 'currency-schema', 'snapshot', 'COMMIT', 'release']);
  for (const envelope of [{ ...empty, workspaceId: id(9) }, { ...empty, transactions: Array(5001).fill(transaction) },
    { ...empty, accounts: [{ ...account, openingPaise: '12.05' }] }]) {
    const invalid = fixture(envelope);
    await assert.rejects(() => readPersonalCsv(invalid.pool, scope), { code: 'export_snapshot_unavailable', status: 422 });
    assert.deepEqual(invalid.events, [begin, 'debt-schema', 'investment-schema', 'card-schema', 'currency-schema', 'snapshot', 'ROLLBACK', 'release']);
  }
});

test('legacy complete export is byte-identical for an empty staged currency table and fails closed otherwise', async () => {
  const absent = fixture(empty), staged = fixture(empty, 'empty');
  assert.equal(await readPersonalCsv(absent.pool, scope), await readPersonalCsv(staged.pool, scope));
  assert.deepEqual(staged.events, [begin, 'debt-schema', 'investment-schema', 'card-schema', 'currency-schema', 'currency-records', 'snapshot', 'COMMIT', 'release']);
  const present = fixture(empty, 'present');
  await assert.rejects(readPersonalCsv(present.pool, scope), { code: 'currency_export_required', status: 422 });
  assert.deepEqual(present.events, [begin, 'debt-schema', 'investment-schema', 'card-schema', 'currency-schema', 'currency-records', 'ROLLBACK', 'release']);
  const error = fixture(empty, 'error');
  await assert.rejects(readPersonalCsv(error.pool, scope), /Read denied/);
  assert.deepEqual(error.events, [begin, 'debt-schema', 'investment-schema', 'card-schema', 'currency-schema', 'currency-records', 'ROLLBACK', 'release']);
});
