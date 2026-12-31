import type { Pool } from 'pg';
import { z } from 'zod';
import type { SplitAllocation } from '../../shared/expense-category-splits.ts';
import { check, conflict, missing } from '../error.ts';
import { requireVersion, runCommand } from '../model.ts';
import type { Scope } from '../model.ts';
import { expenseSplitStorageInput, storeExpenseCategorySplit } from './expense-category-split-storage.ts';

type SplitAccess = { hosted: boolean; localTest: boolean; enabled?: boolean };
type SplitState = { version: number; editable: boolean; allocations: SplitAllocation[] };
const uuid = z.uuid().transform(value => value.toLowerCase());
const clearInput = z.strictObject({ transactionId: uuid, version: z.number().int().min(1).max(2147483647) });
const scopedExpense = `FROM transactions t JOIN memberships m
  ON m.workspace_id = t.workspace_id AND m.user_id = $2 AND m.role = 'owner'
  WHERE t.workspace_id = $1 AND t.id = $3 AND t.kind = 'expense'`;

/** Service for a trusted startup configuration and a scope derived from the current owner session. */
export function expenseCategorySplitService(pool: Pool, access: SplitAccess) {
  const enabled = access.hosted === false && access.localTest === true && access.enabled === true;
  function requireEnabled() {
    if (!enabled) missing('Expense split');
  }

  async function requireOwner(scope: Scope) {
    const { rows } = await pool.query(`SELECT 1 FROM memberships
      WHERE workspace_id = $1 AND user_id = $2 AND role = 'owner'`, [scope.workspaceId, scope.userId]);
    if (!rows.length) missing('Expense');
  }

  return {
    async read(scope: Scope, transactionId: unknown): Promise<SplitState> {
      requireEnabled();
      const id = check(uuid, transactionId);
      const { rows: [state] } = await pool.query<SplitState>(`
        SELECT t.version, t.voided_at IS NULL AS editable, coalesce((
          SELECT jsonb_agg(jsonb_build_object('categoryId', a.category_id, 'amountPaise', a.amount_paise::text)
            ORDER BY a.category_id)
          FROM expense_category_allocations a WHERE a.workspace_id = t.workspace_id AND a.transaction_id = t.id
        ), '[]'::jsonb) AS allocations
        ${scopedExpense}`, [scope.workspaceId, scope.userId, id]);
      return state ?? missing('Expense');
    },

    async replace(scope: Scope, requestKey: unknown, payload: unknown) {
      requireEnabled();
      const input = check(expenseSplitStorageInput, payload);
      const key = check(uuid, requestKey);
      await requireOwner(scope);
      return storeExpenseCategorySplit(pool, scope, key, input);
    },

    async clear(scope: Scope, requestKey: unknown, payload: unknown) {
      requireEnabled();
      const input = check(clearInput, payload);
      const key = check(uuid, requestKey);
      await requireOwner(scope);
      return runCommand(pool, { scope, key, operation: 'expense.category-split.clear', payload: input }, async client => {
        const { rows: [expense] } = await client.query<{ version: number; editable: boolean }>(`
          SELECT t.version, t.voided_at IS NULL AS editable ${scopedExpense} FOR UPDATE OF t`,
        [scope.workspaceId, scope.userId, input.transactionId]);
        if (!expense) missing('Expense');
        requireVersion(expense, input.version);
        if (!expense.editable) conflict('invalid_expense', 'Allocations on a voided expense are read-only.');
        const identity = [scope.workspaceId, input.transactionId];
        const { rows } = await client.query(`SELECT 1 FROM expense_category_splits
          WHERE workspace_id = $1 AND transaction_id = $2`, identity);
        const allocations: SplitAllocation[] = [];
        if (!rows.length) return { version: expense.version, changed: false, allocations };
        if (expense.version === 2147483647) conflict('expense_split_version_limit', 'This expense cannot accept another revision.');
        await client.query('DELETE FROM expense_category_allocations WHERE workspace_id = $1 AND transaction_id = $2', identity);
        await client.query('DELETE FROM expense_category_splits WHERE workspace_id = $1 AND transaction_id = $2', identity);
        const version = expense.version + 1;
        await client.query('UPDATE transactions SET version = $3 WHERE workspace_id = $1 AND id = $2', [...identity, version]);
        await client.query(`INSERT INTO expense_category_split_events
          (workspace_id, transaction_id, transaction_version, actor_id, allocations) VALUES ($1,$2,$3,$4,$5)`,
        [...identity, version, scope.userId, JSON.stringify(allocations)]);
        return { version, changed: true, allocations };
      });
    },
  };
}
