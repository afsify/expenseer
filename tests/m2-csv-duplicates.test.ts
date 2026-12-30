import assert from 'node:assert/strict';
import test from 'node:test';
import type { Account, Category, Transaction } from '../shared/contracts.ts';
import { reviewCsvDuplicates } from '../server/m2/csv-duplicates.ts';

const id = (number: number) => 'aaaaaaaa-0000-4000-8000-' + String(number).padStart(12, '0');
const instant = '2026-06-04T12:00:00+05:30';
const equivalent = '2026-06-04T06:30:00.000Z';
const mapping = { kind: 'Kind', amount: 'Amount', occurredAt: 'When', account: 'Account',
  category: 'Category', destination: 'Destination', notes: 'Notes' };
const account = (number: number, name: string): Account => ({
  id: id(number), name, kind: 'cash', currency: 'INR', openingPaise: '0',
  balancePaise: '0', archivedAt: null, version: 1, hasHistory: false,
});
const category = (number: number, name: string): Category => ({
  id: id(number), name, kind: 'expense', archivedAt: null, version: 1,
});
const references = Object.freeze({
  accounts: Object.freeze([Object.freeze(account(1, 'Cash')), Object.freeze(account(2, 'Savings'))]),
  categories: Object.freeze([Object.freeze(category(3, 'Travel')), Object.freeze(category(4, 'Food'))]),
});
const ledger = (overrides: Partial<Transaction> = {}): Readonly<Transaction> => Object.freeze({
  id: id(10), kind: 'expense', accountId: id(1), categoryId: id(3), destinationId: null,
  accountName: 'Previous cash label', categoryName: 'Previous travel label', destinationName: null,
  amountPaise: '1205', occurredAt: equivalent, notes: 'Fictional memo', voidedAt: null, version: 1, ...overrides,
});
const csv = (...rows: string[]) => [Object.values(mapping).join(','), ...rows].join('\n');
const expense = `expense,12.05,${instant},Cash,Travel,,Fictional memo`;
const transfer = `transfer,12.05,${instant},Cash,,Savings,Fictional memo`;

test('groups all matching CSV records and sorted existing IDs by exact paise and instant', () => {
  const snapshot = Object.freeze([ledger({ id: id(12).toUpperCase(), accountId: id(1).toUpperCase() }),
    ledger({ id: id(11) })]);
  const result = reviewCsvDuplicates(csv(expense, expense.replace('12.05', '12.06'),
    expense.replace(instant, equivalent)), mapping, references, snapshot);
  assert.ok(result.ok);
  assert.deepEqual(result.possibleDuplicates, [{ records: [2, 4], existingTransactionIds: [id(11), id(12)] }]);
  assert.deepEqual(result.rows.map(row => [row.record, row.input.amount, row.input.occurredAt]),
    [[2, '12.05', instant], [3, '12.06', instant], [4, '12.05', equivalent]]);
  assert.equal(snapshot[0].id, id(12).toUpperCase());
});

test('returns within-file and ledger-only groups in first-record order and excludes voided matches', () => {
  const result = reviewCsvDuplicates(csv(expense, transfer, expense), mapping, references, [
    ledger({ voidedAt: equivalent }),
    ledger({ id: id(11), kind: 'transfer', destinationId: id(2), categoryId: null }),
  ]);
  assert.ok(result.ok);
  assert.deepEqual(result.possibleDuplicates, [
    { records: [2, 4], existingTransactionIds: [] },
    { records: [3], existingTransactionIds: [id(11)] },
  ]);
});

test('does not conflate category, kind, notes, amount, transfer direction or different instants', () => {
  const result = reviewCsvDuplicates(csv(expense, transfer), mapping, references, [
    ledger({ categoryId: id(4) }), ledger({ id: id(11), kind: 'income' }),
    ledger({ id: id(12), notes: 'fictional memo' }), ledger({ id: id(13), amountPaise: '1206' }),
    ledger({ id: id(14), occurredAt: '2026-06-04T06:30:00.001Z' }),
    ledger({ id: id(15), kind: 'transfer', accountId: id(2), destinationId: id(1), categoryId: null }),
  ]);
  assert.ok(result.ok);
  assert.deepEqual(result.possibleDuplicates, []);
});

test('preserves parse and reference errors before comparing any ledger entry', () => {
  const unreadable = [ledger()];
  Object.defineProperty(unreadable, 0, { get() { assert.fail('ledger accessed'); } });
  assert.deepEqual(reviewCsvDuplicates(csv(expense.replace('12.05', '12.005')), mapping, references, unreadable),
    { ok: false, stage: 'preview', issues: [{ record: 2, code: 'amount' }] });
  assert.deepEqual(reviewCsvDuplicates(csv(expense.replace('Cash', 'Unknown')), mapping, references, unreadable),
    { ok: false, stage: 'references', issues: [{ record: 2, field: 'account', code: 'missing' }] });
});

test('withholds partial evidence on malformed snapshot comparison fields or repeated IDs', () => {
  for (const invalid of [
    { amountPaise: '1205\n' }, { amountPaise: '9000000000000001' }, { occurredAt: '2026-02-30T06:30:00Z' },
    { accountId: 'broken' }, { categoryId: null }, { voidedAt: '' }, { destinationId: id(2) }, { notes: 'a\0b' },
    { id: id(10).toUpperCase() },
  ]) {
    assert.deepEqual(reviewCsvDuplicates(csv(expense), mapping, references, [ledger(), ledger({ id: id(11), ...invalid })]),
      { ok: false, stage: 'transaction_snapshot', index: 1 });
  }
  const brokenReferences = { ...references, accounts: [account(1, 'Cash'), account(2, 'Savings')] };
  brokenReferences.accounts[0].id = 'broken';
  assert.deepEqual(reviewCsvDuplicates(csv(expense), mapping, brokenReferences, []),
    { ok: false, stage: 'reference_snapshot', record: 2 });
});
