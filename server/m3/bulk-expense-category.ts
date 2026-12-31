import type { PoolClient } from 'pg';
import { z } from 'zod';
import { bulkExpenseLimit } from '../../shared/bulk-expense-category.ts';
import type { BulkExpenseReceipt } from '../../shared/bulk-expense-category.ts';
import { conflict, missing } from '../error.ts';
import { requireVersion } from '../model.ts';
import { identifier } from '../validation.ts';

const uuid = identifier.transform(value => value.toLowerCase());
export const bulkExpenseInput = z.strictObject({
  categoryId: uuid,
  items: z.array(z.strictObject({ id: uuid, version: z.number().int().min(1).max(2147483647) }))
    .min(2).max(bulkExpenseLimit).refine(items => new Set(items.map(item => item.id)).size === items.length,
      'Each transaction must be selected only once.'),
});

export async function reassignExpenseCategory(client: PoolClient, workspaceId: string, input: z.infer<typeof bulkExpenseInput>, protectFixtureSplits = false) {
  const category = await client.query(`SELECT 1 FROM categories
    WHERE workspace_id = $1 AND id = $2 AND kind = 'expense' AND archived_at IS NULL FOR UPDATE`, [workspaceId, input.categoryId]);
  if (category.rowCount !== 1) missing('Active expense category');

  const versions = new Map(input.items.map(item => [item.id, item.version]));
  const { rows } = await client.query<{ id: string; category_id: string; version: number; kind: string; voided_at: string | null }>(
    `SELECT id, category_id, version, kind, voided_at FROM transactions
      WHERE workspace_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`, [workspaceId, [...versions.keys()]]);
  if (rows.length !== versions.size) missing('Selected expense transactions');
  const changed: string[] = [];
  for (const row of rows) {
    const version = versions.get(row.id);
    if (version === undefined) missing('Selected expense transactions');
    if (row.kind !== 'expense' || row.voided_at !== null) conflict('bulk_expense_ineligible', 'Select active expenses only.');
    requireVersion(row, version);
    if (row.category_id !== input.categoryId) {
      if (row.version === 2147483647) conflict('bulk_expense_version_limit', 'A selected expense cannot accept another revision.');
      changed.push(row.id);
    }
  }
  if (protectFixtureSplits) {
    const split = await client.query(`SELECT 1 FROM expense_category_splits
      WHERE workspace_id = $1 AND transaction_id = ANY($2::uuid[]) LIMIT 1`, [workspaceId, [...versions.keys()]]);
    if (split.rows.length) {
      conflict('expense_split_clear_required', 'Clear category splits on the selected expenses before bulk recategorization.');
    }
  }
  if (changed.length) {
    const update = await client.query(`UPDATE transactions SET category_id = $3, version = version + 1
      WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND kind = 'expense' AND voided_at IS NULL`,
    [workspaceId, changed, input.categoryId]);
    if (update.rowCount !== changed.length) conflict('stale_version', 'The selected expenses changed. Refresh before retrying.');
  }
  const changedIds = new Set(changed);
  const items: BulkExpenseReceipt[] = rows.map(row => ({ id: row.id,
    version: row.version + Number(changedIds.has(row.id)), changed: changedIds.has(row.id) }));
  return { categoryId: input.categoryId, items };
}
