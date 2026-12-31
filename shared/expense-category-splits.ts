import { z } from 'zod';
import { MAX_PAISE } from './money.ts';

const uuid = z.uuid().transform(value => value.toLowerCase());
const paiseText = /^[1-9][0-9]{0,15}(?![\s\S])/;
const allocationInput = z.array(z.strictObject({
  categoryId: uuid, amountPaise: z.string().max(16).regex(paiseText),
})).min(2).max(8);

export type SplitExpense = { kind: string; amountPaise: string; voidedAt: string | null };
export type SplitCategory = { id: string; kind: string; archivedAt: string | null };
export type SplitAllocation = z.output<typeof allocationInput>[number];
type Failure = 'invalid_expense' | 'invalid_allocations' | 'duplicate_category' | 'unavailable_category' | 'amount_mismatch';
type Result = { ok: true; allocations: SplitAllocation[] } | { ok: false; code: Failure };

/** The caller must resolve the expense and category snapshot from the same authenticated workspace. */
export function validateExpenseCategorySplit(expense: SplitExpense, input: unknown,
  workspaceCategories: readonly SplitCategory[]): Result {
  if (expense.kind !== 'expense' || expense.voidedAt !== null || !paiseText.test(expense.amountPaise)
      || BigInt(expense.amountPaise) > MAX_PAISE) return { ok: false, code: 'invalid_expense' };
  const parsed = allocationInput.safeParse(input);
  if (!parsed.success) return { ok: false, code: 'invalid_allocations' };

  const categories = new Map(workspaceCategories.map(category => [category.id.toLowerCase(), category]));
  const seen = new Set<string>();
  let total = 0n;
  for (const { categoryId, amountPaise } of parsed.data) {
    if (seen.has(categoryId)) return { ok: false, code: 'duplicate_category' };
    seen.add(categoryId);
    const category = categories.get(categoryId);
    if (!category || category.kind !== 'expense' || category.archivedAt !== null) {
      return { ok: false, code: 'unavailable_category' };
    }
    total += BigInt(amountPaise);
    if (total > BigInt(expense.amountPaise)) return { ok: false, code: 'amount_mismatch' };
  }
  return total === BigInt(expense.amountPaise)
    ? { ok: true, allocations: parsed.data }
    : { ok: false, code: 'amount_mismatch' };
}
