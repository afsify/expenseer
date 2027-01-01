import type { PoolClient } from 'pg';
import type { z } from 'zod';
import type { SplitAllocation } from '../../shared/expense-category-splits.ts';
import { parseRupees } from '../../shared/money.ts';
import { conflict, missing } from '../error.ts';
import { createTransaction, transaction } from '../ledger.ts';
import { requireVersion } from '../model.ts';
import type { Scope } from '../model.ts';
import { postingPatch } from '../validation.ts';
import { writeExpenseCategorySplit } from './expense-category-split-storage.ts';

export const fixtureCloneInput = postingPatch;

/** Called only by the synthetic clone route within its workspace-locked idempotent command. */
export async function cloneFixtureTransaction(client: PoolClient, scope: Scope, sourceId: string,
  input: z.infer<typeof fixtureCloneInput>) {
  const { rows: [source] } = await client.query<{ version: number; kind: string; voided_at: Date | null;
    amount_paise: string; account_id: string; category_id: string; active: boolean; split: boolean }>(`
    SELECT t.version, t.kind, t.voided_at, t.amount_paise::text, t.account_id, t.category_id,
      a.archived_at IS NULL AND c.archived_at IS NULL AND c.id IS NOT NULL AS active,
      EXISTS (SELECT 1 FROM expense_category_splits s
        WHERE s.workspace_id = t.workspace_id AND s.transaction_id = t.id) AS split
    FROM transactions t JOIN memberships m ON m.workspace_id = t.workspace_id AND m.user_id = $2 AND m.role = 'owner'
    JOIN accounts a ON a.workspace_id = t.workspace_id AND a.id = t.account_id
    LEFT JOIN categories c ON c.workspace_id = t.workspace_id AND c.id = t.category_id
    WHERE t.workspace_id = $1 AND t.id = $3 FOR UPDATE OF t`, [scope.workspaceId, scope.userId, sourceId]);
  if (!source) missing('Transaction');
  requireVersion(source, input.version);
  const posting = input.transaction;
  if (source.voided_at || !source.active || !['expense', 'income'].includes(source.kind) || posting.kind === 'transfer') {
    conflict('clone_unavailable', 'This transaction or its original account or category is unavailable for cloning.');
  }
  let allocations: SplitAllocation[] = [];
  if (source.split) {
    if (source.kind !== 'expense' || posting.kind !== 'expense'
        || posting.accountId.toLowerCase() !== source.account_id || posting.categoryId.toLowerCase() !== source.category_id
        || parseRupees(posting.amount).toString() !== source.amount_paise) {
      conflict('split_clone_posting_changed', 'Keep the original account, category, and amount to clone this expense’s split.');
    }
    allocations = (await client.query<SplitAllocation>(`SELECT category_id AS "categoryId", amount_paise::text AS "amountPaise"
      FROM expense_category_allocations WHERE workspace_id = $1 AND transaction_id = $2 ORDER BY category_id`,
    [scope.workspaceId, sourceId])).rows;
    if (allocations.length < 2 || allocations.length > 8) {
      conflict('split_clone_invalid_allocations', 'The original expense has an invalid split.');
    }
  }
  const clone = await createTransaction(client, scope.workspaceId, posting);
  if (!source.split) return clone;
  await writeExpenseCategorySplit(client, scope, { transactionId: clone.id, version: clone.version, allocations });
  return transaction(client, scope.workspaceId, clone.id);
}
