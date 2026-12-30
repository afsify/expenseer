import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { rupeeInput } from '../../shared/money.ts';
import { indiaCalendarDate, paymentStatusLabel } from '../../shared/planned-payments.ts';
import type { PlannedPayment } from '../../shared/planned-payments.ts';
import { api, errorMessage, RequestFailure, useRequest } from '../api.ts';
import { Money, Status } from '../widgets.tsx';

type Draft = { title: string; amount: string; dueDate: string; note: string };
type Change = { path: string; method: 'POST' | 'PATCH'; body: Draft | (Draft & { version: number })
  | { version: number; status: 'completed' | 'cancelled' }; key: string };

const rejected = new Set(['invalid_input', 'invalid_json', 'origin_denied', 'csrf_denied', 'sign_in_required',
  'workspace_required', 'not_found', 'stale_version', 'plan_closed', 'plan_limit', 'plan_version_limit', 'rate_limited']);

export function PlannedPayments({ csrf, revision }: { csrf: string; revision: number }) {
  const plans = useRequest<{ items: PlannedPayment[] }>('/planned-payments', revision);
  const request = useRef<AbortController | null>(null);
  const unresolved = useRef<Change | null>(null);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => () => request.current?.abort(), []);

  async function send(change: Change, retrying = false) {
    if (request.current || (unresolved.current && !retrying)) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      await api<PlannedPayment>(change.path, { method: change.method, body: change.body, key: change.key,
        csrf, signal: controller.signal, expectedStatus: change.path === '/planned-payments' ? 201 : 200 });
      if (controller.signal.aborted) return;
      unresolved.current = null;
      setRetry(false);
      plans.retry();
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (retrying || !(failure instanceof RequestFailure && failure.status >= 400 && failure.status < 500
          && rejected.has(failure.code))) {
        unresolved.current = change;
        setRetry(true);
        setError('The result is unclear. Retry the original change, or reopen Planned payments and check the list before submitting again.');
      } else {
        setError(errorMessage(failure));
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const today = indiaCalendarDate();
  const disabled = busy || retry;

  function save(draft: Draft, plan?: PlannedPayment) {
    void send(plan ? { path: '/planned-payments/' + plan.id, method: 'PATCH', body: { ...draft, version: plan.version },
      key: crypto.randomUUID() } : { path: '/planned-payments', method: 'POST', body: draft, key: crypto.randomUUID() });
  }

  function close(plan: PlannedPayment, status: 'completed' | 'cancelled') {
    void send({ path: '/planned-payments/' + plan.id + '/close', method: 'POST',
      body: { version: plan.version, status }, key: crypto.randomUUID() });
  }

  return <>
    <div className="page-heading"><div><h1>Planned payments</h1>
      <p>Planning only. These reminders do not pay anyone, create transactions, or affect your balance.</p></div></div>
    {error && <div className="panel field-stack"><p role="alert" className="error-message">{error}</p>
      {retry ? <button className="button secondary" disabled={busy} onClick={() => {
        if (unresolved.current) void send(unresolved.current, true);
      }}>Retry original change</button> : <button className="text-button" onClick={plans.retry}>Refresh plans</button>}
    </div>}
    {!plans.data ? <Status error={plans.error} retry={plans.retry} pending="Loading planned payments…" /> :
      <section className="panel field-stack" aria-label="Manual planned payments">
        {!plans.data.items.length && <p>No planned payments yet.</p>}
        {plans.data.items.map(plan => <article key={plan.id + ':' + plan.version} className="field-stack">
          <h2>{plan.title}</h2>
          <p>{paymentStatusLabel(plan, today)}{plan.status !== 'planned' && ' · read-only'}</p>
          <dl className="detail-list">
            <dt>Planned amount</dt><dd><Money value={plan.amountPaise} /></dd>
            <dt>Due date (IST)</dt><dd><time dateTime={plan.dueDate}>{plan.dueDate}</time></dd>
            {plan.note && <><dt>Note</dt><dd>{plan.note}</dd></>}
          </dl>
          {plan.status === 'planned' && <>
            <PlanForm plan={plan} disabled={disabled} save={draft => save(draft, plan)} />
            <div className="actions">
              <button type="button" className="button secondary" disabled={disabled}
                onClick={() => close(plan, 'completed')}>Mark completed manually</button>
              <button type="button" className="button secondary" disabled={disabled}
                onClick={() => close(plan, 'cancelled')}>Cancel plan</button>
            </div>
          </>}
        </article>)}
        {plans.data.items.length < 100 ? <PlanForm disabled={disabled} save={save} /> :
          <p>This workspace has reached its 100-item limit, including completed and cancelled plans.</p>}
      </section>}
  </>;
}

function PlanForm({ plan, disabled, save }: { plan?: PlannedPayment; disabled: boolean; save: (draft: Draft) => void }) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    save({ title: String(data.get('title')), amount: String(data.get('amount')),
      dueDate: String(data.get('dueDate')), note: String(data.get('note')) });
  }

  return <form onSubmit={submit}><fieldset className="field-stack" disabled={disabled}>
    <legend>{plan ? 'Edit ' + plan.title : 'New planned payment'}</legend>
    <label>Title<input name="title" maxLength={80} required defaultValue={plan?.title} /></label>
    <label>Amount (INR)<input name="amount" inputMode="decimal" maxLength={17} required
      defaultValue={plan ? rupeeInput(plan.amountPaise) : ''} /></label>
    <label>Due date (IST)<input name="dueDate" type="date" min="2000-01-01" max="2099-12-31" required
      defaultValue={plan?.dueDate ?? ''} /></label>
    <label>Note (optional)<input name="note" maxLength={300} defaultValue={plan?.note ?? ''} /></label>
    <button className="button primary">{plan ? 'Save plan changes' : 'Create plan'}</button>
  </fieldset></form>;
}
