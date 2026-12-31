import assert from 'node:assert/strict';
import test from 'node:test';
import { validateExpenseCategorySplit } from '../shared/expense-category-splits.ts';

const category = (n: number) => ({ id: 'aaaaaaaa-0000-4000-8000-00000000000' + n, kind: 'expense', archivedAt: null });
const a = category(1);
const b = category(2);
const expense = { kind: 'expense', amountPaise: '1205', voidedAt: null };
const split = [{ categoryId: a.id, amountPaise: '1000' }, { categoryId: b.id, amountPaise: '205' }];

test('accepts 2–8 exact allocations without retaining callers’ mutable objects', () => {
  const result = validateExpenseCategorySplit(expense, split, [a, b]);
  assert.deepEqual(result, { ok: true, allocations: split });
  assert.ok(result.ok);
  assert.notEqual(result.allocations[0], split[0]);
  const eight = [1, 2, 3, 4, 5, 6, 7, 8].map(category);
  assert.equal(validateExpenseCategorySplit({ ...expense, amountPaise: '8' },
    eight.map(({ id }) => ({ categoryId: id, amountPaise: '1' })), eight).ok, true);
  assert.deepEqual(validateExpenseCategorySplit({ ...expense, amountPaise: '9000000000000000' },
    [{ categoryId: a.id, amountPaise: '8999999999999999' }, { categoryId: b.id, amountPaise: '1' }], [a, b]).ok, true);
});

test('rejects short, long and malformed allocations and any inexact sum', () => {
  for (const input of [[split[0]], Array(9).fill(split[0]), ...['0', '1.20', '-1', '1e3', '01', '1\n'].map(amountPaise =>
    [split[0], { ...split[1], amountPaise }]), [split[0], { ...split[1], workspaceId: 'injected' }]]) {
    assert.deepEqual(validateExpenseCategorySplit(expense, input, [a, b]), { ok: false, code: 'invalid_allocations' });
  }
  for (const amountPaise of ['204', '206']) {
    assert.deepEqual(validateExpenseCategorySplit(expense, [split[0], { ...split[1], amountPaise }], [a, b]),
      { ok: false, code: 'amount_mismatch' });
  }
});

test('rejects duplicate, missing, archived and wrong-kind categories', () => {
  assert.deepEqual(validateExpenseCategorySplit(expense, [split[0], { ...split[1], categoryId: a.id.toUpperCase() }], [a, b]),
    { ok: false, code: 'duplicate_category' });
  for (const refs of [[a], [a, { ...b, archivedAt: '2026-01-01' }], [a, { ...b, kind: 'income' }]]) {
    assert.deepEqual(validateExpenseCategorySplit(expense, split, refs), { ok: false, code: 'unavailable_category' });
  }
});

test('refuses voids, transfers, income and nonpositive or noncanonical source amounts', () => {
  for (const value of [{ ...expense, voidedAt: '2026-01-01' }, { ...expense, kind: 'transfer' },
    { ...expense, kind: 'income' }, { ...expense, amountPaise: '0' }, { ...expense, amountPaise: '1205\n' }]) {
    assert.deepEqual(validateExpenseCategorySplit(value, split, [a, b]), { ok: false, code: 'invalid_expense' });
  }
});
