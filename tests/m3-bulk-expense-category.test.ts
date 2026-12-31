import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { bulkExpenseInput, reassignExpenseCategory } from '../server/m3/bulk-expense-category.ts';

const id = (n: number) => 'aaaaaaaa-0000-4000-8000-00000000000' + n;
const input = { categoryId: id(3), items: [{ id: id(2), version: 1 }, { id: id(1), version: 1 }] };
const active = [{ id: id(1), version: 1, category_id: id(4), kind: 'expense', voided_at: null },
  { id: id(2), version: 1, category_id: id(3), kind: 'expense', voided_at: null }];
test('validates bounded distinct IDs and rejects injected scope', () => {
  assert.ok(bulkExpenseInput.safeParse(input).success);
  assert.equal(bulkExpenseInput.safeParse({ ...input, items: [input.items[0], { ...input.items[0], id: id(2).toUpperCase() }] }).success, false);
  assert.equal(bulkExpenseInput.safeParse({ ...input, items: [input.items[0]] }).success, false);
  assert.equal(bulkExpenseInput.safeParse({ ...input, items: Array(26).fill(input.items[0]) }).success, false);
  assert.equal(bulkExpenseInput.safeParse({ ...input, workspaceId: id(6) }).success, false);
});

test('locks in ID order, updates only changed categories and preserves no-op versions', async () => {
  const client = { async query(sql: string, args: unknown[]) {
    if (sql.includes('FROM categories')) { assert.deepEqual(args, [id(6), id(3)]); return { rowCount: 1 }; }
    if (sql.startsWith('SELECT')) { assert.match(sql, /ORDER BY id FOR UPDATE/); return { rows: active }; }
    assert.match(sql, /UPDATE transactions SET category_id = \$3, version = version \+ 1/);
    assert.deepEqual(args, [id(6), [id(1)], id(3)]);
    return { rowCount: 1 };
  } } as unknown as PoolClient;
  assert.deepEqual(await reassignExpenseCategory(client, id(6), input), { categoryId: id(3),
    items: [{ id: id(1), version: 2, changed: true }, { id: id(2), version: 1, changed: false }] });
});

test('missing, mixed, voided and stale batches fail without an update', async () => {
  for (const [rows, code] of [[[active[0]], 'not_found'], [[active[0], { ...active[1], kind: 'income' }], 'bulk_expense_ineligible'],
    [[active[0], { ...active[1], voided_at: '2026-01-01' }], 'bulk_expense_ineligible'],
    [[active[0], { ...active[1], version: 2 }], 'stale_version']] as const) {
    const client = { async query(sql: string) {
      assert.match(sql, /^SELECT/);
      return sql.includes('FROM categories') ? { rowCount: 1 } : { rows };
    } } as unknown as PoolClient;
    await assert.rejects(reassignExpenseCategory(client, id(6), input), { code });
  }
});
