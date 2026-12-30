import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import type { Account } from '../../shared/contracts.ts';
import { api, useRequest } from '../api.ts';
import { Money, Status } from '../widgets.tsx';
import { createReconciliationController } from './reconciliation-controller.ts';

export function ReconcileStatement({ csrf, revision }: { csrf: string; revision: number }) {
  const [controller] = useState(() => createReconciliationController((path, body, signal) =>
    api(path, { method: 'POST', body, csrf, signal, expectedStatus: 200 })));
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const accounts = useRequest<{ items: Account[] }>('/accounts', revision);
  const filtered = accounts.data?.items ?? [];
  const hasSelectedAccount = filtered.some(item => item.id === state.draft.accountId);
  useLayoutEffect(() => () => controller.cancel(), [controller]);

  return <>
    <div className="page-heading"><div><h1>Reconcile statements</h1></div></div>
    <section className="panel field-stack" aria-label="Statement balance comparison">
      <p>Compare the statement with today's ledger before the cutoff. Later edits and voids affect this balance.</p>
      {!accounts.data && <Status error={accounts.error} retry={accounts.retry} pending="Loading accounts…" />}
      {accounts.data && !filtered.length && <p role="status">Add an account before comparing a statement.</p>}
      {filtered.length > 0 && <form className="field-stack" onSubmit={event => {
        event.preventDefault();
        if (hasSelectedAccount) void controller.submit();
      }}>
        <label className="field"><span>Account</span>
          <select required value={state.draft.accountId} onChange={event => controller.edit('accountId', event.target.value)}>
            <option value="">Choose an account</option>
            {filtered.map(item => <option value={item.id} key={item.id}>{item.name}{item.archivedAt ? ' (archived)' : ''}</option>)}
          </select>
        </label>
        <label className="field"><span>Exclusive cutoff (IST, UTC+05:30)</span>
          <input type="datetime-local" step="1" required value={state.draft.cutoffIst}
            onChange={event => controller.edit('cutoffIst', event.target.value)} />
        </label>
        <label className="field"><span>Statement balance (INR)</span>
          <input type="text" required maxLength={18} autoComplete="off" placeholder="e.g. -125.50"
            value={state.draft.statementBalance} onChange={event => controller.edit('statementBalance', event.target.value)} />
        </label>
        <div className="actions"><button className="button primary" disabled={!hasSelectedAccount || state.loading}>
          {state.loading ? 'Comparing…' : 'Compare balances'}
        </button></div>
      </form>}
      {state.loading && <p role="status">Comparing balances…</p>}
      {state.error && <p role="alert" className="error-message">{state.error}</p>}
      {state.comparison && hasSelectedAccount && <div role="status">
        <dl className="detail-list">
          <dt>Statement balance</dt><dd><Money value={state.comparison.statementPaise} /></dd>
          <dt>Ledger balance</dt><dd><Money value={state.comparison.ledgerPaise} /></dd>
          <dt>Variance (statement minus ledger)</dt><dd><Money value={state.comparison.variancePaise} /></dd>
        </dl>
      </div>}
    </section>
  </>;
}
