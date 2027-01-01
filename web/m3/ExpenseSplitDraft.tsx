import { useEffect, useRef, useState } from 'react';
import type { SplitAllocation, SplitExpense } from '../../shared/expense-category-splits.ts';
import { api, errorMessage } from '../api.ts';
import { Money, Status } from '../widgets.tsx';
import { initialSplitDraft, reviewSplitDraft, splitDraftCategories } from './split-allocation-draft.ts';
import type { DraftCategory, DraftLine } from './split-allocation-draft.ts';

type Row = DraftLine & { id: number };
type CategoryResult = { attempt: number; data?: DraftCategory[]; error?: string };

export function ExpenseSplitDraft({ expense, allocations, version, cancel, save, busy }: {
  expense: SplitExpense; allocations: readonly SplitAllocation[]; version: number; cancel: () => void; save: (allocations: readonly SplitAllocation[]) => void; busy: boolean;
}) {
  const [rows, setRows] = useState<Row[]>(() => initialSplitDraft(allocations).map((row, index) => ({ ...row, id: index + 1 })));
  const nextId = useRef(rows.length + 1);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<CategoryResult>({ attempt: -1 });

  useEffect(() => {
    const controller = new AbortController();
    void api<unknown>('/categories', { signal: controller.signal }).then(value => {
      const data = splitDraftCategories(value);
      if (!controller.signal.aborted) setResult({ attempt, data });
    }).catch(error => {
      if (!controller.signal.aborted) setResult({ attempt, error: errorMessage(error) });
    });
    return () => controller.abort();
  }, [attempt]);

  const current = result.attempt === attempt ? result : undefined;
  const categories = current?.data;
  const review = categories ? reviewSplitDraft(expense, rows, categories) : undefined;
  const activeCount = categories?.filter(category => category.archivedAt === null).length ?? 0;
  const remaining = review?.remainingPaise;
  const over = remaining !== undefined && remaining !== null && BigInt(remaining) < 0n;

  function change(id: number, patch: Partial<DraftLine>) {
    setRows(previous => previous.map(row => row.id === id ? { ...row, ...patch } : row));
  }

  function addLine() {
    const id = nextId.current++;
    setRows(previous => previous.length < 8 ? [...previous, { id, categoryId: '', amount: '' }] : previous);
  }

  function removeLine(id: number) {
    setRows(previous => previous.length > 2 ? previous.filter(row => row.id !== id) : previous);
  }

  return <div className="field-stack" aria-label="Category split draft">
    <p>Draft preview · Version {version}. Review all allocations before saving.</p>
    {!categories ? <Status error={current?.error} retry={() => setAttempt(value => value + 1)} pending="Loading available categories…" />
      : <>
        {activeCount < 2 && <p role="status">At least two active expense categories are required for a valid split draft.</p>}
        {rows.map((row, index) => {
          const selected = new Set(rows.filter(other => other.id !== row.id).map(other => other.categoryId.toLowerCase()));
          const currentCategory = categories.find(category => category.id === row.categoryId);
          return <fieldset className="field-stack" key={row.id} disabled={busy}>
            <legend>Allocation {index + 1}</legend>
            <div className="form-columns">
              <label>Category {index + 1}<select value={row.categoryId} onChange={event => change(row.id, { categoryId: event.target.value })}>
                <option value="">Choose active expense category</option>
                {row.categoryId && !currentCategory && <option value={row.categoryId} disabled>Unavailable category</option>}
                {currentCategory && currentCategory.archivedAt !== null && <option value={currentCategory.id} disabled>{currentCategory.name} (Archived)</option>}
                {categories.filter(category => category.archivedAt === null).map(category =>
                  <option key={category.id} value={category.id} disabled={selected.has(category.id.toLowerCase())}>{category.name}</option>)}
              </select></label>
              <label>Amount (₹) {index + 1}<input inputMode="decimal" maxLength={17} value={row.amount}
                onChange={event => change(row.id, { amount: event.target.value })} /></label>
            </div>
            <button type="button" className="button secondary small" aria-label={'Remove allocation ' + (index + 1)}
              disabled={rows.length <= 2} onClick={() => removeLine(row.id)}>Remove allocation</button>
          </fieldset>;
        })}
        <button type="button" className="button secondary" disabled={busy || rows.length >= 8} onClick={addLine}>Add allocation</button>
        <div className="field-stack" aria-label="Split draft validation">
          <p>Expense total: <Money value={expense.amountPaise} /></p>
          {remaining === undefined || remaining === null ? <p>Remaining: enter valid amounts first.</p>
            : <p>{over ? 'Overallocated: ' : 'Remaining: '}<Money value={over ? (-BigInt(remaining)).toString() : remaining} /></p>}
          <p role="status">{review?.message}</p>
        </div>
      </>}
    <button type="button" className="button primary" disabled={busy || review?.valid !== true}
      onClick={() => { if (review?.valid === true) save(review.allocations); }}>Save category split</button>
    <button type="button" className="button secondary" disabled={busy} onClick={cancel}>Cancel split draft</button>
  </div>;
}
