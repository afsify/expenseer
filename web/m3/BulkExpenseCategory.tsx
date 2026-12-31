import { useState } from 'react';
import { bulkExpenseLimit } from '../../shared/bulk-expense-category.ts';
import type { BulkExpenseReceipt } from '../../shared/bulk-expense-category.ts';
import type { Category, Transaction } from '../../shared/contracts.ts';
import { useRequest, useSubmission } from '../api.ts';
import { Money, Status } from '../widgets.tsx';

export function BulkExpenseCategory({ items, csrf, refresh }: { items: Transaction[]; csrf: string; refresh: () => void }) {
  const categories = useRequest<{ items: Category[] }>('/categories');
  const write = useSubmission(csrf);
  const [selected, setSelected] = useState<string[]>([]);
  const [categoryId, setCategoryId] = useState('');
  const [review, setReview] = useState(false);
  const eligible = items.filter(item => item.kind === 'expense' && !item.voidedAt);
  const active = categories.data?.items.filter(category => category.kind === 'expense' && !category.archivedAt) ?? [];
  const picked = eligible.filter(item => selected.includes(item.id));
  const target = active.find(category => category.id === categoryId);
  if (eligible.length < 2) return null;
  return <section className="panel field-stack" aria-label="Bulk expense category">
    <h3>Change category for selected expenses</h3>
    {!categories.data && <Status error={categories.error} retry={categories.retry} />}
    {write.error && <p role="alert">{write.error} Refresh Activity before selecting again if the rows have changed.</p>}
    {!review ? <fieldset className="field-stack" disabled={write.busy}><legend>Select 2–25 active expenses</legend>
      {eligible.map(item => <label key={item.id}><input type="checkbox" checked={selected.includes(item.id)}
        disabled={selected.length >= bulkExpenseLimit && !selected.includes(item.id)}
        onChange={event => {
          const checked = event.target.checked;
          setSelected(current => checked ? [...current, item.id] : current.filter(id => id !== item.id));
        }} /> {item.notes || item.categoryName || 'Expense'} · <Money value={item.amountPaise} /></label>)}
      <label>New expense category<select value={categoryId} onChange={event => setCategoryId(event.target.value)}>
        <option value="">Choose category</option>{active.map(category => <option key={category.id} value={category.id}>{category.name}</option>)}
      </select></label>
      <button type="button" className="button secondary" disabled={picked.length < 2 || !target}
        onClick={() => setReview(true)}>Review category change</button>
    </fieldset> : <div className="field-stack">
      <p>Change {picked.length} expenses to {target?.name}? Amounts and balances stay the same.</p>
      <ul>{picked.map(item => <li key={item.id}>{item.notes || item.categoryName || 'Expense'} · <Money value={item.amountPaise} /></li>)}</ul>
      <button type="button" className="button primary" disabled={write.busy || !target || picked.length < 2} onClick={() =>
        void write.submit<{ items: BulkExpenseReceipt[] }>('/bulk-expense-category', 'POST',
          { categoryId, items: picked.map(({ id, version }) => ({ id, version })) }, refresh)}>Confirm category change</button>
      <button type="button" className="button secondary" disabled={write.busy} onClick={() => {
        setReview(false); setSelected([]); setCategoryId('');
      }}>Cancel selection</button>
      {write.error && <button type="button" className="button secondary" disabled={write.busy} onClick={refresh}>Refresh Activity</button>}
    </div>}
  </section>;
}
