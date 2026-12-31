import assert from 'node:assert/strict';
import test from 'node:test';
import type { PoolClient } from 'pg';
import { updateTransaction } from '../server/ledger.ts';
import { reassignExpenseCategory } from '../server/m3/bulk-expense-category.ts';

test('ordinary edit and bulk commands never read restricted split tables', async () => {
  const current = { id: 'expense', categoryId: 'food', kind: 'expense', accountId: 'cash',
    destinationId: null, amountPaise: '100', version: 1, voidedAt: null };
  let writes = 0;
  const client = {
    async query(sql: string) {
      assert.doesNotMatch(sql, /expense_category_split/);
      if (sql.includes('FROM accounts WHERE')) return { rows: [{ currency: 'INR', archived_at: null }] };
      if (sql.includes('FROM categories')) return { rowCount: 1, rows: [{ kind: 'expense', archived_at: null }] };
      if (sql.includes('FROM transactions t JOIN accounts')) return { rows: [current] };
      if (sql.includes('SELECT id, category_id')) return { rows: [
        { id: 'expense', category_id: 'food', version: 1, kind: 'expense', voided_at: null },
        { id: 'ordinary', category_id: 'food', version: 1, kind: 'expense', voided_at: null },
      ] };
      if (sql.startsWith('UPDATE transactions')) {
        writes++;
        return { rowCount: writes };
      }
      assert.match(sql, /SELECT id FROM transactions/);
      return { rowCount: 1 };
    },
  } as unknown as PoolClient;
  await updateTransaction(client, 'workspace', current.id, 1, {
    kind: 'expense', accountId: 'cash', categoryId: 'food', amount: '1.00',
    occurredAt: '2026-06-17T06:30:00Z', notes: 'Fictional note',
  });
  await reassignExpenseCategory(client, 'workspace', {
    categoryId: 'travel', items: [{ id: 'expense', version: 1 }, { id: 'ordinary', version: 1 }],
  });
  assert.equal(writes, 2);
});
