import assert from 'node:assert/strict';
import test from 'node:test';
import type { Transaction } from '../shared/contracts.ts';
import { categoryReport } from '../server/m2/category-report.ts';

const id = (n: number) => 'aaaaaaaa-0000-4000-8000-' + String(n).padStart(12, '0');
const from = '2026-06-01T00:00:00+05:30';
const to = '2026-07-01T00:00:00+05:30';
const middle = '2026-06-15T12:00:00+05:30';
const row = (n: number, fields: Partial<Transaction> = {}): Readonly<Transaction> => Object.freeze({
  id: id(n), kind: 'expense', categoryId: id(100), categoryName: 'Fictional travel', amountPaise: '100',
  occurredAt: middle, voidedAt: null, accountId: id(500), accountName: 'Fictional cash',
  destinationId: null, destinationName: null, notes: '', version: 1, ...fields,
});

test('uses the existing half-open time range and excludes transfers and voided transactions', () => {
  const result = categoryReport(Object.freeze([
    row(1, { occurredAt: '2026-05-31T18:30:00Z' }),
    row(2, { occurredAt: '2026-05-31T18:29:59.999Z' }),
    row(3, { occurredAt: '2026-06-30T18:29:59.999Z' }),
    row(4, { occurredAt: to }),
    row(5, { voidedAt: '2026-07-02T12:00:00+05:30' }),
    row(6, { kind: 'transfer', categoryId: null, categoryName: null, destinationId: id(501) }),
    row(7, { kind: 'income', categoryId: id(101), categoryName: 'Fictional salary', amountPaise: '501' }),
  ]), from, to);
  assert.deepEqual(result, {
    ok: true, from: '2026-05-31T18:30:00.000Z', to: '2026-06-30T18:30:00.000Z',
    incomePaise: '501', expensesPaise: '200', netFlowPaise: '301',
    groups: [
      { categoryId: id(101), categoryName: 'Fictional salary', kind: 'income', count: 1, amountPaise: '501' },
      { categoryId: id(100), categoryName: 'Fictional travel', kind: 'expense', count: 2, amountPaise: '200' },
    ],
  });
});

test('preserves category identity across renames and equal labels with stable order and exact large totals', () => {
  const rows = [
    row(3, { categoryName: 'Fictional current name', categoryId: id(100).toUpperCase(), amountPaise: '9000000000000000' }),
    row(2, { categoryName: 'Fictional previous name', amountPaise: '9000000000000000' }),
    row(4, { categoryName: 'Fictional current name', categoryId: id(102), amountPaise: '1' }),
    row(5, { categoryName: 'Fictional void label', voidedAt: middle, occurredAt: '2026-06-20T12:00:00+05:30' }),
  ];
  const result = categoryReport(rows, from, to);
  assert.ok(result.ok);
  assert.equal(result.netFlowPaise, '-18000000000000001');
  assert.deepEqual(result.groups, [
    { categoryId: id(100), categoryName: 'Fictional current name', kind: 'expense', count: 2, amountPaise: '18000000000000000' },
    { categoryId: id(102), categoryName: 'Fictional current name', kind: 'expense', count: 1, amountPaise: '1' },
  ]);
  assert.deepEqual(categoryReport([...rows].reverse(), from, to), result);
});

test('accepts leap-day ranges and rejects invalid, equal-instant and reversed bounds', () => {
  const valid = categoryReport([], '2024-02-29T00:00:00+05:30', '2024-03-01T00:00:00+05:30');
  assert.ok(valid.ok);
  assert.deepEqual([valid.incomePaise, valid.expensesPaise, valid.netFlowPaise, valid.groups], ['0', '0', '0', []]);
  for (const [start, end] of [
    ['2026-02-29T00:00:00+05:30', to], ['2026-06-01', to], [from, '2026-05-31T18:30:00Z'],
    [to, from], [from, '2026-07-01T00:00:00+14:01'],
  ]) assert.deepEqual(categoryReport([], start, end), { ok: false, code: 'invalid_range' });
});

test('fails closed on malformed report fields even when the row would otherwise be excluded', () => {
  for (const fields of [
    { amountPaise: '1\n' }, { amountPaise: '1.00' }, { amountPaise: '9000000000000001' },
    { amountPaise: '0' }, { occurredAt: '2026-06-31T12:00:00Z' }, { voidedAt: '' }, { id: 'wrong' },
    { categoryId: null }, { categoryName: '   ' }, { kind: 'transfer' }, { categoryName: 'bad\0name' },
    { occurredAt: to, amountPaise: '-5' },
  ] satisfies Partial<Transaction>[]) {
    assert.deepEqual(categoryReport([row(1), row(2, fields)], from, to), { ok: false, code: 'invalid_row', index: 1 });
  }
});

test('rejects repeated transaction identities and category direction conflicts without returning partial totals', () => {
  assert.deepEqual(categoryReport([row(1), row(2, { id: id(1).toUpperCase() })], from, to),
    { ok: false, code: 'duplicate_row', index: 1 });
  assert.deepEqual(categoryReport([row(1), row(2, { kind: 'income' })], from, to),
    { ok: false, code: 'category_direction', index: 1 });
});
