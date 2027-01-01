import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Category } from '../../shared/contracts.ts';
import { currentIndiaMonth, rupeeInput } from '../../shared/money.ts';
import { useRequest, useSubmission } from '../api.ts';
import { Money, Status } from '../widgets.tsx';

type Budget = { categoryId: string; categoryName: string; archived: boolean; version: number;
  limitPaise: string; spentPaise: string; remainingPaise: string; overBudget: boolean };

export function Budgets({ csrf, revision }: { csrf: string; revision: number }) {
  const [month, setMonth] = useState(currentIndiaMonth);
  return <>
    <div className="page-heading"><div><h1>Budgets</h1></div>
      <label className="month-select"><span>Budget month (IST)</span>
        <input type="month" min="2000-01" max="2099-12" value={month} onChange={event => {
          if (event.target.validity.valid && event.target.value) setMonth(event.target.value);
        }} />
      </label>
    </div>
    <BudgetMonth key={month} month={month} csrf={csrf} revision={revision} />
  </>;
}

function BudgetMonth({ month, csrf, revision }: { month: string; csrf: string; revision: number }) {
  const budgets = useRequest<{ items: Budget[]; allocationAware?: true }>('/budgets?month=' + encodeURIComponent(month), revision);
  const categories = useRequest<{ items: Category[] }>('/categories', revision);
  const write = useSubmission(csrf);
  if (!budgets.data) return <Status error={budgets.error} retry={budgets.retry} pending="Loading budgets…" />;
  const { items } = budgets.data;
  const available = categories.data?.items.filter(category => category.kind === 'expense' && !category.archivedAt
    && !items.some(item => item.categoryId === category.id)) ?? [];
  function save(event: FormEvent<HTMLFormElement>, version: number | null, categoryId?: string) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    void write.submit('/budgets', 'PATCH', { month, version, categoryId: categoryId ?? data.get('categoryId'),
      limit: data.get('limit') }, budgets.retry);
  }
  return <section className="panel field-stack" aria-label="Monthly category budgets">
    {budgets.data.allocationAware === true && <p>Spending follows expense category allocations, including expenses excluded from category reports.</p>}
    {!items.length && <p>No budgets set for this month.</p>}
    {items.map(item => <div className="field-stack" key={item.categoryId}>
      <h2>{item.categoryName}{item.archived ? ' (archived)' : ''}</h2>
      <dl className="detail-list">
        <dt>Budget</dt><dd><Money value={item.limitPaise} /></dd>
        <dt>Spent</dt><dd><Money value={item.spentPaise} /></dd>
        <dt>{item.overBudget ? 'Over budget by' : 'Remaining'}</dt>
        <dd><Money value={item.overBudget ? (-BigInt(item.remainingPaise)).toString() : item.remainingPaise} /></dd>
      </dl>
      {!item.archived && <form className="actions" onSubmit={event => save(event, item.version, item.categoryId)}>
        <label>Budget amount (INR)<input name="limit" inputMode="decimal" maxLength={17} required
          defaultValue={rupeeInput(item.limitPaise)} /></label>
        <button className="button secondary" disabled={write.busy}>Update budget</button>
      </form>}
    </div>)}
    {!categories.data && <Status error={categories.error} retry={categories.retry} pending="Loading categories…" />}
    {available.length > 0 && items.length < 100 && <form className="field-stack" onSubmit={event => save(event, null)}>
      <label>Expense category<select name="categoryId" required defaultValue="">
        <option value="" disabled>Choose a category</option>
        {available.map(category => <option key={category.id} value={category.id}>{category.name}</option>)}
      </select></label>
      <label>Budget amount (INR)<input name="limit" inputMode="decimal" maxLength={17} required /></label>
      <button className="button primary" disabled={write.busy}>Set budget</button>
    </form>}
    {write.error && <><p role="alert" className="error-message">{write.error}</p>
      <button type="button" className="text-button" onClick={budgets.retry}>Refresh budgets</button></>}
  </section>;
}
