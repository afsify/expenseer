import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import type { Pool } from 'pg';
import { formatPersonalXlsx, readPersonalXlsx } from '../server/m3/personal-xlsx.ts';
import { formatPersonalCsv } from '../server/m2/personal-export.ts';

const id = (n: number) => 'aaaaaaaa-0000-4000-8000-' + String(n).padStart(12, '0');
const scope = { workspaceId: id(1), userId: id(2) };
const at = '2026-06-01T00:00:00.000Z';
const account = { id: id(3), name: '=2+2', kind: 'cash' as const, currency: 'INR' as const,
  openingPaise: '-1', balancePaise: '-9000000000000001', archivedAt: at, hasHistory: true, version: 1 };
const category = { id: id(4), name: 'Fictional & <travel> "💡"', kind: 'expense' as const, archivedAt: null, version: 1 };
const transaction = { id: id(5), accountId: account.id, categoryId: category.id, destinationId: null,
  accountName: account.name, categoryName: category.name, destinationName: null, kind: 'expense' as const,
  amountPaise: '9000000000000000', occurredAt: at, voidedAt: at, notes: '@fictional\r\n_x0041_x0042_\t\u0001', version: 2 };
const snapshot = { complete: true as const, workspaceId: scope.workspaceId, references: { accounts: [account], categories: [category] },
  transactions: [transaction] };
const empty = { workspaceId: scope.workspaceId, accounts: [], categories: [], transactions: [] };

function inspect(bytes: Buffer): Record<string, string[][]> {
  const result = spawnSync('python3', ['ci/check-personal-xlsx.py'], { input: bytes, encoding: 'utf8', maxBuffer: 48 * 1024 * 1024 });
  assert.equal(result.status, 0, 'Independent ZIP/XML checker failed.');
  return JSON.parse(result.stdout);
}

test('deterministic OOXML workbook round trips formula-like text, Unicode, XML escapes and exact decimals independently', () => {
  const before = formatPersonalCsv(snapshot);
  const bytes = formatPersonalXlsx(snapshot);
  assert.deepEqual(formatPersonalXlsx(snapshot), bytes);
  assert.equal(formatPersonalCsv(snapshot), before);
  const parsed = inspect(bytes);
  assert.deepEqual(parsed.Accounts, [['id', 'name', 'kind', 'currency', 'opening_balance_inr', 'balance_inr', 'archived_at'],
    [account.id, account.name, 'cash', 'INR', '-0.01', '-90000000000000.01', at]]);
  assert.deepEqual(parsed.Categories, [['id', 'name', 'kind', 'archived_at'], [category.id, category.name, 'expense', '']]);
  assert.deepEqual(parsed.Transactions, [['id', 'kind', 'currency', 'account_id', 'destination_account_id', 'category_id',
    'amount_inr', 'occurred_at', 'voided_at', 'notes'], [transaction.id, 'expense', 'INR', account.id, '', category.id,
    '90000000000000.00', at, at, transaction.notes]]);
  const other = { ...account, id: id(6), name: 'Fictional destination', archivedAt: null };
  const transfer = { ...transaction, id: id(7), kind: 'transfer' as const, destinationId: other.id,
    destinationName: other.name, categoryId: null, categoryName: null, amountPaise: '1', voidedAt: null, notes: 'Fictional transfer' };
  const incomeCategory = { ...category, id: id(8), kind: 'income' as const };
  const income = { ...transaction, id: id(9), kind: 'income' as const, categoryId: incomeCategory.id,
    categoryName: incomeCategory.name, amountPaise: '1234', voidedAt: null, notes: 'Fictional income' };
  const additional = inspect(formatPersonalXlsx({ ...snapshot,
    references: { accounts: [account, other], categories: [category, incomeCategory] }, transactions: [transfer, income] }));
  assert.deepEqual(additional.Transactions.slice(1), [
    [transfer.id, 'transfer', 'INR', account.id, other.id, '', '0.01', at, '', transfer.notes],
    [income.id, 'income', 'INR', account.id, '', incomeCategory.id, '12.34', at, '', income.notes],
  ]);
  assert.equal(bytes.includes(scope.workspaceId), false);
  assert.equal(bytes.includes(scope.userId), false);
  for (const notes of ['+2', '-2', '=2+2', '\u200b=2+2', '\tfictional', 'literal _x005F_']) {
    assert.equal(inspect(formatPersonalXlsx({ ...snapshot, transactions: [{ ...transaction, notes }] })).Transactions[1][9], notes);
  }
});

function fixture(envelope: unknown, own = true) {
  const events: string[] = [];
  const pool = { async connect() {
    return { async query(sql: string, params?: unknown[]) {
      if (['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'COMMIT', 'ROLLBACK'].includes(sql)) {
        events.push(sql); return { rows: [] };
      }
      if (sql.startsWith('SELECT 1 FROM memberships')) {
        assert.deepEqual(params, [scope.workspaceId, scope.userId]);
        assert.ok(sql.includes("role = 'owner'"));
        events.push('owner'); return { rowCount: own ? 1 : 0 };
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
        events.push('currency-schema'); return { rows: [{ present: false }] };
      }
      assert.equal((sql.match(/WHERE workspace_id = \$1::uuid/g) ?? []).length, 3);
      assert.deepEqual(params, [scope.workspaceId, 1001, 1001, 5001]);
      events.push('snapshot'); return { rows: [envelope] };
    }, release() { events.push('release'); } };
  } } as unknown as Pool;
  return { events, pool };
}
const begin = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';
test('owner-scoped read-only snapshot; empty workbook, foreign and incomplete results fail closed', async () => {
  const good = fixture(empty);
  assert.deepEqual(Object.values(inspect(await readPersonalXlsx(good.pool, scope))).map(rows => rows.length), [1, 1, 1]);
  assert.deepEqual(good.events, [begin, 'owner', 'debt-schema', 'investment-schema', 'card-schema', 'currency-schema', 'snapshot', 'COMMIT', 'release']);
  const foreign = fixture(empty, false);
  await assert.rejects(() => readPersonalXlsx(foreign.pool, scope), { status: 404, code: 'not_found' });
  assert.deepEqual(foreign.events, [begin, 'owner', 'ROLLBACK', 'release']);
  for (const envelope of [{ ...empty, workspaceId: id(9) }, { ...empty, transactions: Array(5001).fill(transaction) }]) {
    const invalid = fixture(envelope);
    await assert.rejects(() => readPersonalXlsx(invalid.pool, scope), { status: 422, code: 'xlsx_snapshot_unavailable' });
    assert.deepEqual(invalid.events, [begin, 'owner', 'debt-schema', 'investment-schema', 'card-schema', 'currency-schema', 'snapshot', 'ROLLBACK', 'release']);
  }
  assert.throws(() => formatPersonalXlsx({ ...snapshot, transactions: Array(5001).fill(transaction) }), { status: 422 });
});
