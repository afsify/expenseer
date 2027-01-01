import { useEffect, useState, useSyncExternalStore } from 'react';
import { api, RequestFailure } from '../api.ts';
import { Money } from '../widgets.tsx';
import { createReportController, ReportTooLarge } from './report-controller.ts';

function ReportExclusions({ value }: { value: unknown }) {
  if (!value || typeof value !== 'object' || !('count' in value) || !('amountPaise' in value)
      || typeof value.count !== 'number' || typeof value.amountPaise !== 'string' || !/^\d+$/.test(value.amountPaise)) return null;
  return <><dt>Excluded expenses</dt><dd>{value.count} · <Money value={value.amountPaise} /> omitted from these totals</dd></>;
}

export function CategoryReport() {
  const [controller] = useState(() => createReportController(async (path, signal) => {
    try {
      return await api(path, { signal, expectedStatus: 200 });
    } catch (error) {
      if (error instanceof RequestFailure && error.status === 422 && error.code === 'report_range_too_large') {
        throw new ReportTooLarge(error.message);
      }
      throw error;
    }
  }));
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  useEffect(() => () => controller.cancel(), [controller]);

  return <>
    <div className="page-heading"><div><h1>Category reports</h1></div></div>
    <section className="panel field-stack" aria-label="Report dates">
      <form className="field-stack" onSubmit={event => { event.preventDefault(); void controller.submit(); }}>
        <p>Dates are inclusive and use India Standard Time.</p>
        <div className="filter-grid">
          <label className="field"><span>Start date</span><input type="date" required value={state.dates.from}
            onChange={event => controller.setDate('from', event.target.value)} /></label>
          <label className="field"><span>End date</span><input type="date" required value={state.dates.through}
            min={state.dates.from || undefined} onChange={event => controller.setDate('through', event.target.value)} /></label>
        </div>
        <div className="actions"><button className="button primary" disabled={state.phase === 'loading'}>View report</button></div>
      </form>
      {state.phase === 'loading' && <p role="status">Loading report…</p>}
      {state.phase === 'empty' && <p role="status">No income or expenses in this date range.</p>}
      {state.error && <p role="alert" className="error-message">{state.error}</p>}
    </section>
    {state.report && <section className="panel field-stack" aria-label="Category report results">
      {state.report.allocationAware === true && <p>Expense category allocations are included. One split may contribute to multiple categories.</p>}
      <dl className="detail-list">
        <dt>Income</dt><dd><Money value={state.report.incomePaise} /></dd>
        <dt>Expenses</dt><dd><Money value={state.report.expensesPaise} /></dd>
        {'reportingExclusions' in state.report && <ReportExclusions value={state.report.reportingExclusions} />}
        <dt>Net flow</dt><dd><Money value={state.report.netFlowPaise} /></dd>
      </dl>
      {(['income', 'expense'] as const).map(kind => {
        const groups = state.report!.groups.filter(group => group.kind === kind);
        return groups.length > 0 && <section key={kind} className="field-stack">
          <h2>{kind === 'income' ? 'Income by category' : 'Expenses by category'}</h2>
          <ul className="compact-list">{groups.map(group => <li className="category-row" key={group.categoryId}>
            <span><strong>{group.categoryName}</strong> <small>{group.count} {group.count === 1 ? 'record' : 'records'}</small></span>
            <Money value={group.amountPaise} />
          </li>)}</ul>
        </section>;
      })}
    </section>}
  </>;
}
