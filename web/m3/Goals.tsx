import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { rupeeInput } from '../../shared/money.ts';
import { api, errorMessage, RequestFailure, useRequest } from '../api.ts';
import { Money, Status } from '../widgets.tsx';

type Goal = { id: string; title: string; targetPaise: string; savedPaise: string; remainingPaise: string;
  targetDate: string | null; reached: boolean; archived: boolean; version: number };
type Draft = { title: string; target: string; saved: string; targetDate: string | null };
type Change = { path: string; method: 'POST' | 'PATCH'; body: Draft | (Draft & { version: number })
  | { version: number; confirm: true }; key: string };

const rejected = new Set(['invalid_input', 'invalid_json', 'origin_denied', 'csrf_denied', 'sign_in_required',
  'workspace_required', 'not_found', 'stale_version', 'archived_goal', 'goal_limit', 'goal_version_limit', 'rate_limited']);

export function Goals({ csrf, revision }: { csrf: string; revision: number }) {
  const goals = useRequest<{ items: Goal[] }>('/goals', revision);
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
      await api<Goal>(change.path, { method: change.method, body: change.body, key: change.key,
        csrf, signal: controller.signal, expectedStatus: change.path === '/goals' ? 201 : 200 });
      if (controller.signal.aborted) return;
      unresolved.current = null;
      setRetry(false);
      goals.retry();
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (retrying || !(failure instanceof RequestFailure && failure.status >= 400 && failure.status < 500
          && rejected.has(failure.code))) {
        unresolved.current = change;
        setRetry(true);
        setError('The result is unclear. Retry the original change, or reopen Goals and check the list before submitting again.');
      } else {
        setError(errorMessage(failure));
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function save(draft: Draft, goal?: Goal) {
    void send(goal ? { path: '/goals/' + goal.id, method: 'PATCH', body: { ...draft, version: goal.version },
      key: crypto.randomUUID() } : { path: '/goals', method: 'POST', body: draft, key: crypto.randomUUID() });
  }

  return <>
    <div className="page-heading"><div><h1>Savings goals</h1>
      <p>Track the amount you set aside yourself. Goals do not read account balances, move money, or change your ledger.</p></div></div>
    {error && <div className="panel field-stack"><p role="alert" className="error-message">{error}</p>
      {retry ? <button className="button secondary" disabled={busy} onClick={() => {
        if (unresolved.current) void send(unresolved.current, true);
      }}>Retry original change</button> : <button className="text-button" onClick={goals.retry}>Refresh goals</button>}
    </div>}
    {!goals.data ? <Status error={goals.error} retry={goals.retry} pending="Loading savings goals…" /> :
      <section className="panel field-stack" aria-label="Manual savings goals">
        {!goals.data.items.length && <p>No savings goals yet.</p>}
        {goals.data.items.map(goal => <article key={goal.id + ':' + goal.version} className="field-stack">
          <h2>{goal.title}</h2>
          <p>{goal.archived ? 'Archived · read-only' : goal.reached ? 'Target reached' : 'In progress'}</p>
          <dl className="detail-list">
            <dt>Target</dt><dd><Money value={goal.targetPaise} /></dd>
            <dt>Manually saved</dt><dd><Money value={goal.savedPaise} /></dd>
            <dt>Remaining</dt><dd><Money value={goal.remainingPaise} /></dd>
            {goal.targetDate && <><dt>Target date</dt><dd><time dateTime={goal.targetDate}>{goal.targetDate}</time></dd></>}
          </dl>
          {!goal.archived && <>
            <GoalForm goal={goal} disabled={busy || retry} save={draft => save(draft, goal)} />
            <form onSubmit={event => {
              event.preventDefault();
              void send({ path: '/goals/' + goal.id + '/archive', method: 'POST',
                body: { version: goal.version, confirm: true }, key: crypto.randomUUID() });
            }}>
              <fieldset disabled={busy || retry} className="field-stack"><legend>Archive goal</legend>
                <label><input type="checkbox" required /> I understand this goal will become read-only</label>
                <button className="button secondary">Archive goal</button>
              </fieldset>
            </form>
          </>}
        </article>)}
        {goals.data.items.length < 100 ? <GoalForm disabled={busy || retry} save={save} /> :
          <p>This workspace has reached its 100-goal limit, including archived goals.</p>}
      </section>}
  </>;
}

function GoalForm({ goal, disabled, save }: { goal?: Goal; disabled: boolean; save: (draft: Draft) => void }) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    save({ title: String(data.get('title')), target: String(data.get('target')), saved: String(data.get('saved')),
      targetDate: String(data.get('targetDate')) || null });
  }

  return <form onSubmit={submit}><fieldset className="field-stack" disabled={disabled}>
    <legend>{goal ? 'Edit ' + goal.title : 'New savings goal'}</legend>
    <label>Goal title<input name="title" maxLength={80} required defaultValue={goal?.title} /></label>
    <label>Target (INR)<input name="target" inputMode="decimal" maxLength={17} required
      defaultValue={goal ? rupeeInput(goal.targetPaise) : ''} /></label>
    <label>Manually saved (INR)<input name="saved" inputMode="decimal" maxLength={17} required
      defaultValue={goal ? rupeeInput(goal.savedPaise) : '0.00'} /></label>
    <label>Target date (optional)<input name="targetDate" type="date" min="2000-01-01" max="2099-12-31"
      defaultValue={goal?.targetDate ?? ''} /></label>
    <button className="button primary">{goal ? 'Save goal changes' : 'Create goal'}</button>
  </fieldset></form>;
}
