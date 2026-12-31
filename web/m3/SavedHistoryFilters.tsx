import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { HistoryFilterForm, SavedHistoryFilter } from '../../shared/history-filter-form.ts';
import { api, errorMessage, RequestFailure, useRequest } from '../api.ts';
import { Status } from '../widgets.tsx';

type Change = { path: string; method: 'POST' | 'PATCH';
  body: { name: string; filters: HistoryFilterForm } | { action: 'rename'; name: string; version: number }
    | { action: 'remove'; version: number; confirm: true }; key: string };

const rejected = new Set(['invalid_input', 'invalid_json', 'origin_denied', 'csrf_denied', 'sign_in_required',
  'workspace_required', 'not_found', 'stale_version', 'saved_filter_reference', 'saved_filter_limit', 'saved_filter_name', 'saved_filter_version_limit', 'rate_limited']);

export function SavedHistoryFilters({ csrf, current, onApply }: {
  csrf: string; current: HistoryFilterForm; onApply: (filters: HistoryFilterForm) => boolean;
}) {
  const saved = useRequest<{ items: SavedHistoryFilter[] }>('/saved-history-filters');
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
      await api<unknown>(change.path, { method: change.method, body: change.body, key: change.key,
        csrf, signal: controller.signal, expectedStatus: change.path === '/saved-history-filters' ? 201 : 200 });
      if (controller.signal.aborted) return;
      unresolved.current = null;
      setRetry(false);
      saved.retry();
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (retrying || !(failure instanceof RequestFailure && failure.status >= 400 && failure.status < 500
          && rejected.has(failure.code))) {
        unresolved.current = change;
        setRetry(true);
        setError('The result is unclear. Retry the original change, or reopen Activity and check your saved filters before submitting again.');
      } else {
        setError(errorMessage(failure));
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const disabled = busy || retry;
  async function apply(id: string) {
    if (request.current || unresolved.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const { filters } = await api<{ filters: HistoryFilterForm }>('/saved-history-filters/' + id + '/apply',
        { signal: controller.signal });
      if (!controller.signal.aborted && !onApply(filters)) {
        setError('The filter’s account or category is unavailable. Refresh Activity and try again.');
      }
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name'));
    void send({ path: '/saved-history-filters', method: 'POST', body: { name, filters: current }, key: crypto.randomUUID() });
  }

  return <section className="panel field-stack" aria-label="Saved history filters">
    <h2>Saved filters</h2>
    <p>Apply filters in Activity before saving them. Saved filters, including search terms, are stored in your workspace.</p>
    {error && <div className="field-stack"><p role="alert" className="error-message">{error}</p>
      {retry ? <button className="button secondary" disabled={busy} onClick={() => {
        if (unresolved.current) void send(unresolved.current, true);
      }}>Retry original change</button> : <button className="text-button" onClick={saved.retry}>Refresh saved filters</button>}
    </div>}
    {!saved.data ? <Status error={saved.error} retry={saved.retry} pending="Loading saved filters…" /> : <>
      {!saved.data.items.length && <p>No saved filters yet.</p>}
      {saved.data.items.map(item => <article className="field-stack" key={item.id + ':' + item.version}>
        <h3>{item.name}</h3>
        <div className="actions">
          <button type="button" className="button secondary" disabled={disabled} onClick={() => void apply(item.id)}>
            Apply saved filter
          </button>
          <form onSubmit={event => {
            event.preventDefault();
            const name = String(new FormData(event.currentTarget).get('name'));
            void send({ path: '/saved-history-filters/' + item.id, method: 'PATCH', key: crypto.randomUUID(),
              body: { action: 'rename', version: item.version, name } });
          }}>
            <fieldset className="field-stack" disabled={disabled}><legend>Rename {item.name}</legend>
              <label>New name<input name="name" required maxLength={60} defaultValue={item.name} /></label>
              <button className="button secondary">Rename</button>
            </fieldset>
          </form>
          <form onSubmit={event => {
            event.preventDefault();
            void send({ path: '/saved-history-filters/' + item.id, method: 'PATCH', key: crypto.randomUUID(),
              body: { action: 'remove', version: item.version, confirm: true } });
          }}>
            <fieldset className="field-stack" disabled={disabled}><legend>Remove {item.name}</legend>
              <label><input type="checkbox" required /> Confirm removal</label>
              <button className="button secondary">Remove</button>
            </fieldset>
          </form>
        </div>
      </article>)}
      {saved.data.items.length < 10 ? <form onSubmit={save}><fieldset className="field-stack" disabled={disabled}>
        <legend>Save applied filters</legend>
        <label>Filter name<input name="name" maxLength={60} required /></label>
        <button className="button primary">Save current filters</button>
      </fieldset></form> : <p>You can save up to 10 filters. Remove one to save another.</p>}
    </>}
  </section>;
}
