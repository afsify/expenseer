import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { validateExpenseCategorySplit } from '../../shared/expense-category-splits.ts';
import { conflict, missing } from '../error.ts';
import { requireVersion, runCommand } from '../model.ts';
import type { Scope } from '../model.ts';

const request = z.strictObject({
  transactionId: z.uuid().transform(value => value.toLowerCase()),
  version: z.number().int().min(1).max(2147483647),
  allocations: z.array(z.strictObject({
    categoryId: z.uuid().transform(value => value.toLowerCase()),
    amountPaise: z.string().max(16),
  })).min(2).max(8),
});
export const expenseSplitStorageInput = request;

/** Internal only. A future route must derive scope from the authenticated owner session. */
export function storeExpenseCategorySplit(pool: Pool, scope: Scope, key: string, input: z.infer<typeof request>) {
  return runCommand(pool, { scope, key, operation: 'expense.category-split', payload: input },
    client => writeExpenseCategorySplit(client, scope, input));
}

/** Internal writer for an existing workspace-locked command transaction. */
export async function writeExpenseCategorySplit(client: PoolClient, scope: Scope, input: z.infer<typeof request>) {
  const { rows: [expense] } = await client.query<{ version: number; kind: string; amountPaise: string;
    voidedAt: string | null; categoryId: string }>(`SELECT t.version, t.kind, t.amount_paise::text AS "amountPaise",
    t.voided_at AS "voidedAt", t.category_id AS "categoryId"
    FROM transactions t JOIN memberships m ON m.workspace_id = t.workspace_id AND m.user_id = $2 AND m.role = 'owner'
    WHERE t.workspace_id = $1 AND t.id = $3 FOR UPDATE OF t`, [scope.workspaceId, scope.userId, input.transactionId]);
  if (!expense) missing('Expense');
  requireVersion(expense, input.version);
  const { rows: categories } = await client.query<{ id: string; kind: string; archivedAt: string | null }>(`
    SELECT id, kind, archived_at AS "archivedAt" FROM categories WHERE workspace_id = $1 AND id = ANY($2::uuid[])
    ORDER BY id FOR SHARE`, [scope.workspaceId, input.allocations.map(item => item.categoryId)]);
  const validated = validateExpenseCategorySplit(expense, input.allocations, categories);
  if (!validated.ok) conflict(validated.code, 'The expense allocation could not be saved.');

  const allocations = validated.allocations.sort((a, b) => a.categoryId.localeCompare(b.categoryId));
  const identity = [scope.workspaceId, input.transactionId];
  const { rows: previous } = await client.query<{ categoryId: string; amountPaise: string }>(`
    SELECT category_id AS "categoryId", amount_paise::text AS "amountPaise" FROM expense_category_allocations
    WHERE workspace_id = $1 AND transaction_id = $2 ORDER BY category_id`, identity);
  if (previous.length === allocations.length && previous.every((row, i) =>
    row.categoryId === allocations[i].categoryId && row.amountPaise === allocations[i].amountPaise)) {
    return { version: expense.version, changed: false, allocations };
  }
  if (expense.version === 2147483647) conflict('expense_split_version_limit', 'This expense cannot accept another revision.');
  await client.query(`INSERT INTO expense_category_splits (workspace_id, transaction_id, amount_paise, original_category_id)
    VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [...identity, expense.amountPaise, expense.categoryId]);
  await client.query('DELETE FROM expense_category_allocations WHERE workspace_id = $1 AND transaction_id = $2', identity);
  await client.query(`INSERT INTO expense_category_allocations (workspace_id, transaction_id, category_id, amount_paise)
    SELECT $1, $2, rows.category_id, rows.amount_paise FROM unnest($3::uuid[], $4::bigint[]) rows(category_id, amount_paise)`,
  [...identity, allocations.map(item => item.categoryId), allocations.map(item => item.amountPaise)]);
  const version = expense.version + 1;
  await client.query('UPDATE transactions SET version = $3 WHERE workspace_id = $1 AND id = $2', [...identity, version]);
  await client.query(`INSERT INTO expense_category_split_events
    (workspace_id, transaction_id, transaction_version, actor_id, allocations) VALUES ($1,$2,$3,$4,$5)`,
  [...identity, version, scope.userId, JSON.stringify(allocations)]);
  return { version, changed: true, allocations };
}
