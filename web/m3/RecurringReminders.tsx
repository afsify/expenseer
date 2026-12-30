import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { RecurringReminder } from '../../shared/recurring-reminders.ts';
import { api, errorMessage, RequestFailure, useRequest } from '../api.ts';
import { Money, Status } from '../widgets.tsx';

type Draft = { title: string; amount: string; firstDueDate: string; note: string };
type Change = { path: string; body: Draft | { version: number; dueDate: string } | { version: number; confirm: true }; key: string };

const rejected = new Set(['invalid_input', 'invalid_json', 'origin_denied', 'csrf_denied', 'sign_in_required',
  'workspace_required', 'not_found', 'stale_version', 'reminder_archived', 'reminder_limit', 'reminder_version_limit', 'reminder_date_limit', 'rate_limited']);

export function RecurringReminders({ csrf, revision }: { csrf: string; revision: number }) {
  const reminders = useRequest<{ items: RecurringReminder[] }>('/recurring-reminders', revision);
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
      await api<RecurringReminder>(change.path, { method: 'POST', body: change.body, key: change.key,
        csrf, signal: controller.signal, expectedStatus: change.path === '/recurring-reminders' ? 201 : 200 });
      if (controller.signal.aborted) return;
      unresolved.current = null;
      setRetry(false);
      reminders.retry();
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (retrying || !(failure instanceof RequestFailure && failure.status >= 400 && failure.status < 500
          && rejected.has(failure.code))) {
        unresolved.current = change;
        setRetry(true);
        setError('The result is unclear. Retry the original change, or reopen Monthly reminders and check the list before submitting again.');
      } else {
        setError(errorMessage(failure));
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const disabled = busy || retry;

  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void send({ path: '/recurring-reminders', key: crypto.randomUUID(), body: {
      title: String(form.get('title')), amount: String(form.get('amount')),
      firstDueDate: String(form.get('firstDueDate')), note: String(form.get('note')),
    } });
  }

  return <>
    <div className="page-heading"><div><h1>Monthly reminders</h1>
      <p>Planning only. Completing a reminder moves it to the next month. It does not send notifications, pay anyone, or affect your balance.</p>
      <p>Short months use their last day. Later months return to the day of the first due date.</p></div></div>
    {error && <div className="panel field-stack"><p role="alert" className="error-message">{error}</p>
      {retry ? <button className="button secondary" disabled={busy} onClick={() => {
        if (unresolved.current) void send(unresolved.current, true);
      }}>Retry original change</button> : <button className="text-button" onClick={reminders.retry}>Refresh reminders</button>}
    </div>}
    {!reminders.data ? <Status error={reminders.error} retry={reminders.retry} pending="Loading monthly reminders…" /> :
      <section className="panel field-stack" aria-label="Manual monthly expense reminders">
        {!reminders.data.items.length && <p>No monthly reminders yet.</p>}
        {reminders.data.items.map(reminder => <article key={reminder.id + ':' + reminder.version} className="field-stack">
          <h2>{reminder.title}</h2>
          {reminder.archived && <p>Archived · read-only</p>}
          <dl className="detail-list">
            <dt>Planned amount</dt><dd><Money value={reminder.amountPaise} /></dd>
            <dt>Monthly anchor day</dt><dd>{reminder.anchorDay}</dd>
            <dt>{reminder.archived ? 'Due date at archive (IST)' : 'Next due date (IST)'}</dt>
            <dd><time dateTime={reminder.nextDueDate}>{reminder.nextDueDate}</time></dd>
            {reminder.lastCompletedDueDate && <><dt>Last completed occurrence (IST)</dt>
              <dd><time dateTime={reminder.lastCompletedDueDate}>{reminder.lastCompletedDueDate}</time></dd></>}
            {reminder.note && <><dt>Note</dt><dd>{reminder.note}</dd></>}
          </dl>
          {!reminder.archived && <div className="actions">
            <button type="button" className="button secondary" disabled={disabled} onClick={() => void send({
              path: '/recurring-reminders/' + reminder.id + '/complete', key: crypto.randomUUID(),
              body: { version: reminder.version, dueDate: reminder.nextDueDate },
            })}>Complete occurrence manually</button>
            <form onSubmit={event => {
              event.preventDefault();
              void send({ path: '/recurring-reminders/' + reminder.id + '/archive', key: crypto.randomUUID(),
                body: { version: reminder.version, confirm: true } });
            }}>
              <fieldset className="field-stack" disabled={disabled}><legend>Archive series</legend>
                <label><input type="checkbox" required /> I understand this series will become read-only</label>
                <button className="button secondary">Archive series</button>
              </fieldset>
            </form>
          </div>}
        </article>)}
        {reminders.data.items.length < 100 ? <form onSubmit={create}><fieldset className="field-stack" disabled={disabled}>
          <legend>New monthly reminder</legend>
          <label>Title<input name="title" maxLength={80} required /></label>
          <label>Amount (INR)<input name="amount" inputMode="decimal" maxLength={17} required /></label>
          <label>First due date (IST)<input name="firstDueDate" type="date" min="2000-01-01" max="2099-12-31" required /></label>
          <label>Note (optional)<input name="note" maxLength={300} /></label>
          <button className="button primary">Create monthly reminder</button>
        </fieldset></form> : <p>This workspace has reached its 100-series limit, including archived reminders.</p>}
      </section>}
  </>;
}
