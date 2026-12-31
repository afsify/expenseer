import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { monthBounds, parseRupees } from '../../shared/money.ts';
import { conflict, missing } from '../error.ts';
import { identifier } from '../validation.ts';

export const budgetMonth = z.string().length(7).regex(/^20[0-9]{2}-(0[1-9]|1[0-2])$/);
export const budgetQuery = z.strictObject({ month: budgetMonth });
export const budgetInput = z.strictObject({
  month: budgetMonth, categoryId: identifier,
  limit: z.string().max(17).refine(value => {
    try { return parseRupees(value) > 0n; } catch { return false; }
  }, 'Enter a positive INR amount with up to two decimal places.'),
  version: z.number().int().min(1).max(2147483647).nullable(),
});
type Input = z.infer<typeof budgetInput>;
type Usage = { categoryId: string; categoryName: string; archived: boolean; version: number;
  limitPaise: string; spentPaise: string };

export function budgetUsage(row: Usage) {
  const remaining = BigInt(row.limitPaise) - BigInt(row.spentPaise);
  return { ...row, remainingPaise: remaining.toString(), overBudget: remaining < 0n };
}

export async function readBudgets(pool: Pool, workspaceId: string, month: string, includeSplits = false) {
  const { start, end } = monthBounds(month);
  const originalSpending = `SELECT sum(t.amount_paise) FROM transactions t WHERE t.workspace_id = b.workspace_id
        AND t.category_id = b.category_id AND t.kind = 'expense' AND t.voided_at IS NULL
        AND t.occurred_at >= $3 AND t.occurred_at < $4`;
  const spending = includeSplits ? `SELECT COALESCE((${originalSpending}
        AND NOT EXISTS (SELECT 1 FROM expense_category_splits s
          WHERE s.workspace_id = t.workspace_id AND s.transaction_id = t.id)), 0)
      + COALESCE((SELECT sum(a.amount_paise) FROM expense_category_allocations a JOIN transactions t
          ON t.workspace_id = a.workspace_id AND t.id = a.transaction_id
        WHERE a.workspace_id = b.workspace_id AND a.category_id = b.category_id
          AND t.kind = 'expense' AND t.voided_at IS NULL AND t.occurred_at >= $3 AND t.occurred_at < $4), 0)` : originalSpending;
  const { rows } = await pool.query<Usage>(`SELECT b.category_id AS "categoryId", c.name AS "categoryName",
      c.archived_at IS NOT NULL AS archived, b.version, b.limit_paise::text AS "limitPaise",
      COALESCE((${spending}), 0)::text AS "spentPaise"
    FROM monthly_budgets b JOIN categories c ON c.workspace_id = b.workspace_id AND c.id = b.category_id
    WHERE b.workspace_id = $1 AND b.month = $2 ORDER BY lower(c.name), c.id LIMIT 101`, [workspaceId, month, start, end]);
  if (rows.length > 100) conflict('budget_limit', 'This month has too many budgets to display completely.');
  return { month, items: rows.map(budgetUsage) };
}

export async function saveBudget(client: PoolClient, workspaceId: string, input: Input) {
  const { rows: [category] } = await client.query<{ archived_at: Date | null }>(`SELECT archived_at FROM categories
    WHERE workspace_id = $1 AND id = $2 AND kind = 'expense' FOR UPDATE`, [workspaceId, input.categoryId]);
  if (!category) missing('Expense category');
  if (category.archived_at) conflict('archived_category', 'Archived category budgets are read-only.');
  const key = [workspaceId, input.month, input.categoryId];
  const amount = parseRupees(input.limit).toString();
  if (input.version === null) {
    const { rows: [total] } = await client.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM monthly_budgets WHERE workspace_id = $1 AND month = $2', key.slice(0, 2));
    if (total.count >= 100) conflict('budget_limit', 'This month has reached its budget limit.');
    const result = await client.query(`INSERT INTO monthly_budgets (workspace_id, month, category_id, limit_paise)
      VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [...key, amount]);
    if (!result.rowCount) conflict('stale_version', 'A budget already exists. Refresh budgets first.');
    return { version: 1 };
  }
  const { rows: [result] } = await client.query<{ version: number }>(`UPDATE monthly_budgets SET limit_paise=$4, version=version+1
    WHERE workspace_id=$1 AND month=$2 AND category_id=$3 AND version=$5 RETURNING version`, [...key, amount, input.version]);
  if (!result) conflict('stale_version', 'The budget changed. Refresh budgets first.');
  return result;
}
