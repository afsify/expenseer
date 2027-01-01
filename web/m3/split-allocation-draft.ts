import type { Category } from '../../shared/contracts.ts';
import type { SplitAllocation, SplitExpense } from '../../shared/expense-category-splits.ts';
import { validateExpenseCategorySplit } from '../../shared/expense-category-splits.ts';
import { MAX_PAISE, parseRupees, rupeeInput } from '../../shared/money.ts';

export type DraftCategory = Pick<Category, 'id' | 'name' | 'kind' | 'archivedAt'>;
export type DraftLine = { categoryId: string; amount: string };
type DraftReview = { valid: false; remainingPaise: string | null; message: string }
  | { valid: true; remainingPaise: '0'; message: string; allocations: SplitAllocation[] };

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/i;
const positivePaise = /^[1-9][0-9]{0,15}(?![\s\S])/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function splitDraftCategories(value: unknown): DraftCategory[] {
  const invalid = () => { throw new Error('The available categories could not be verified. Please reload them.'); };
  if (!record(value) || !Array.isArray(value.items)) return invalid();
  const seen = new Set<string>();
  const result: DraftCategory[] = [];
  for (const row of value.items as unknown[]) {
    if (!record(row) || typeof row.id !== 'string' || !uuid.test(row.id)
        || typeof row.name !== 'string' || !row.name.trim()
        || (row.kind !== 'expense' && row.kind !== 'income')
        || (row.archivedAt !== null && typeof row.archivedAt !== 'string')
        || seen.has(row.id.toLowerCase())) return invalid();
    seen.add(row.id.toLowerCase());
    if (row.kind === 'expense') result.push({ id: row.id, name: row.name, kind: row.kind, archivedAt: row.archivedAt });
  }
  return result;
}

export function initialSplitDraft(allocations: readonly SplitAllocation[]): DraftLine[] {
  return allocations.length ? allocations.map(row => ({ categoryId: row.categoryId, amount: rupeeInput(row.amountPaise) }))
    : [{ categoryId: '', amount: '' }, { categoryId: '', amount: '' }];
}

export function reviewSplitDraft(expense: SplitExpense, rows: readonly DraftLine[],
  categories: readonly DraftCategory[]): DraftReview {
  const fail = (message: string, remainingPaise: string | null): DraftReview => ({ valid: false, message, remainingPaise });
  if (expense.kind !== 'expense' || expense.voidedAt !== null || !positivePaise.test(expense.amountPaise)
      || BigInt(expense.amountPaise) > MAX_PAISE) return fail('This expense is not eligible for a split draft.', null);
  if (rows.length < 2 || rows.length > 8) return fail('Use two to eight allocation lines.', null);

  const allocations: SplitAllocation[] = [];
  let total = 0n;
  let incomplete = false;
  for (const row of rows) {
    if (!row.amount) { incomplete = true; continue; }
    let amount: bigint;
    try { amount = parseRupees(row.amount); }
    catch { return fail('Enter rupees with up to two decimal places on every line.', null); }
    if (amount <= 0n) return fail('Every allocation must be greater than zero.', null);
    total += amount;
    if (!row.categoryId) incomplete = true;
    allocations.push({ categoryId: row.categoryId, amountPaise: amount.toString() });
  }
  const remainingPaise = (BigInt(expense.amountPaise) - total).toString();
  if (incomplete) return fail('Choose a category and enter an amount on every line.', remainingPaise);
  const result = validateExpenseCategorySplit(expense, allocations, categories);
  if (!result.ok) {
    const messages: Record<typeof result.code, string> = {
      invalid_expense: 'This expense is not eligible for a split draft.',
      invalid_allocations: 'Use two to eight valid allocations.',
      duplicate_category: 'Use each expense category only once.',
      unavailable_category: 'Choose an active expense category for every allocation.',
      amount_mismatch: 'The allocations must add up exactly to the expense amount.',
    };
    return fail(messages[result.code], remainingPaise);
  }
  return { valid: true, remainingPaise: '0', message: 'Draft totals match. No changes have been saved.', allocations: result.allocations };
}
