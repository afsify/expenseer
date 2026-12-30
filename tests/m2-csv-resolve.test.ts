import assert from 'node:assert/strict';
import test from 'node:test';
import type { Account, Category } from '../shared/contracts.ts';
import { resolveCsvPreview } from '../server/m2/csv-resolve.ts';

const timestamp = '2026-06-04T12:00:00+05:30';
const mapping = { kind: 'Kind', amount: 'Amount', occurredAt: 'Date', account: 'Account',
  category: 'Category', destination: 'Destination', notes: 'Notes' };
const cashId = 'aaaaaaaa-0000-4000-8000-000000000001';
const savingsId = 'aaaaaaaa-0000-4000-8000-000000000002';
const account = (id: string, name: string, archivedAt: string | null = null): Readonly<Account> =>
  Object.freeze({ id, name, archivedAt, kind: 'cash', currency: 'INR', openingPaise: '0',
    balancePaise: '0', version: 1, hasHistory: false });
const category = (id: string, name: string, kind: Category['kind'], archivedAt: string | null = null): Readonly<Category> =>
  Object.freeze({ id, name, kind, archivedAt, version: 1 });
const expense = category('aaaaaaaa-0000-4000-8000-000000000003', 'Travel', 'expense');
const income = category('aaaaaaaa-0000-4000-8000-000000000004', 'Travel', 'income');
const snapshot = Object.freeze({
  accounts: Object.freeze([account(cashId, 'Cash'), account(savingsId, 'Savings')]),
  categories: Object.freeze([expense, income]),
});
const csv = (...rows: string[]) => [Object.values(mapping).join(','), ...rows].join('\r\n');
const row = (kind: string, accountName: string, categoryName = '', destination = '', amount = '0.01') =>
  [kind, amount, timestamp, accountName, categoryName, destination, '"Fictional, memo"'].join(',');

test('resolves normalized names by direction and preserves exact money, timestamps, and notes', () => {
  assert.deepEqual(resolveCsvPreview(csv(
    row('expense', ' ＣＡＳＨ ', ' travel ', '', '90000000000000'),
    row('income', 'Savings', 'Travel'),
    row('transfer', 'cash', '', ' Ｓａｖｉｎｇｓ '),
  ), mapping, snapshot), {
    ok: true, headers: Object.values(mapping), rows: [
      { record: 2, input: { kind: 'expense', accountId: cashId, categoryId: expense.id,
        amount: '90000000000000.00', occurredAt: timestamp, notes: 'Fictional, memo' } },
      { record: 3, input: { kind: 'income', accountId: savingsId, categoryId: income.id,
        amount: '0.01', occurredAt: timestamp, notes: 'Fictional, memo' } },
      { record: 4, input: { kind: 'transfer', accountId: cashId, destinationId: savingsId,
        amount: '0.01', occurredAt: timestamp, notes: 'Fictional, memo' } },
    ],
  });
});

test('does not resolve CSV IDs as IDs and withholds all rows when references fail', () => {
  assert.deepEqual(resolveCsvPreview(csv(
    row('expense', 'Cash', 'Travel'),
    row('expense', cashId, expense.id),
    row('transfer', 'Cash', '', 'Unknown'),
  ), mapping, snapshot), { ok: false, stage: 'references', issues: [
    { record: 3, field: 'account', code: 'missing' },
    { record: 3, field: 'category', code: 'missing' },
    { record: 4, field: 'destination', code: 'missing' },
  ] });
});

test('rejects archived references, normalized collisions, and categories in the wrong direction', () => {
  const archived = { accounts: [
    ...snapshot.accounts, account('old-cash', ' CASH ', timestamp), account('old-wallet', 'Wallet', timestamp),
  ], categories: [
    expense, category('duplicate-travel', 'Ｔｒａｖｅｌ', 'expense', timestamp),
    category('old-food', 'Food', 'expense', timestamp),
  ] };
  assert.deepEqual(resolveCsvPreview(csv(
    row('expense', 'Cash', 'Travel'),
    row('expense', 'Wallet', 'Food'),
    row('income', 'Savings', 'Travel'),
    row('transfer', 'Savings', '', 'Wallet'),
  ), mapping, archived), { ok: false, stage: 'references', issues: [
    { record: 2, field: 'account', code: 'ambiguous' },
    { record: 2, field: 'category', code: 'ambiguous' },
    { record: 3, field: 'account', code: 'archived' },
    { record: 3, field: 'category', code: 'archived' },
    { record: 4, field: 'category', code: 'wrong_direction' },
    { record: 5, field: 'destination', code: 'archived' },
  ] });
});

test('rejects a transfer when distinct names resolve to the same account ID', () => {
  const aliased = { ...snapshot, accounts: [...snapshot.accounts, account(cashId.toUpperCase(), 'Alias')] };
  assert.deepEqual(resolveCsvPreview(csv(row('transfer', 'Cash', '', 'Alias')), mapping, aliased),
    { ok: false, stage: 'references', issues: [{ record: 2, field: 'destination', code: 'same_account' }] });
});

test('preserves preview validation errors before accessing snapshot references', () => {
  const unreadable = { get accounts(): readonly Account[] { assert.fail('snapshot accessed'); },
    get categories(): readonly Category[] { assert.fail('snapshot accessed'); } };
  assert.deepEqual(resolveCsvPreview(csv(row('expense', 'Cash', 'Travel', '', '0.001')), mapping, unreadable),
    { ok: false, stage: 'preview', issues: [{ record: 2, code: 'amount' }] });
});
