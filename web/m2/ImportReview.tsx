import { useState, useSyncExternalStore } from 'react';
import { api, RequestFailure } from '../api.ts';
import { canConfirm, createImportReview, fields, StaleImportReview } from './import-controller.ts';

const labels = { kind: 'Type', amount: 'Amount', occurredAt: 'Date', account: 'Account',
  category: 'Category', destination: 'Destination', notes: 'Notes' };

async function requestPreview(body: unknown, csrf: string) {
  // The preview endpoint has a record-error response outside the shared ApiError shape.
  const response = await fetch('/api/v1/imports/csv/preview', {
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', method: 'POST', body: JSON.stringify(body),
  });
  if (response.status === 200) return response.json();
  if (response.status === 401) window.dispatchEvent(new Event('expenseer-session-expired'));
  const result = await response.json().catch(() => null);
  if (response.status === 400 && result?.ok === false && Array.isArray(result.issues)) {
    const records = [...new Set(result.issues.map((issue: { record?: unknown } | null) => issue?.record)
      .filter((record: unknown): record is number => typeof record === 'number' && Number.isInteger(record)
        && record >= 1 && record <= 501))];
    const summary = records.slice(0, 10).join(', ');
    throw new Error(summary ? 'Check CSV records ' + summary + (records.length > 10 ? ' and others.' : '.')
      : 'Check the CSV rows and mapped columns.');
  }
  throw new Error(typeof result?.error?.message === 'string' ? result.error.message : 'Expenseer could not preview this CSV.');
}

/** Mount within the authenticated workspace and keep mounted while an attempt is unresolved. */
export function ImportReview({ sessionKey, csrf }: { sessionKey: string; csrf: string }) {
  return <ImportReviewSession key={JSON.stringify([sessionKey, csrf])} csrf={csrf} />;
}

function ImportReviewSession({ csrf }: { csrf: string }) {
  const [controller] = useState(() => createImportReview({
    preview: body => requestPreview(body, csrf),
    async confirm(body, key) {
      try {
        return await api('/imports/csv/confirm', { method: 'POST', body, csrf, key, expectedStatus: 201 });
      } catch (error) {
        if (error instanceof RequestFailure && error.status === 409 && error.code === 'stale_import_review') {
          throw new StaleImportReview(error.message);
        }
        throw error;
      }
    },
  }));
  const state = useSyncExternalStore(controller.subscribe, controller.getState);
  const [acknowledged, setAcknowledged] = useState(false);
  const locked = state.phase === 'posting' || state.phase === 'unresolved' || state.phase === 'complete';
  const required = fields.slice(0, 4);

  return <section className="panel field-stack" aria-label="CSV import">
    <h2>Import CSV</h2>
    {!state.completed && <form className="field-stack" onSubmit={event => { event.preventDefault(); void controller.preview(); }}>
      <label className="field"><span>CSV text</span>
        <textarea value={state.input.csv} disabled={locked} maxLength={16 * 1024}
          onChange={event => controller.setCsv(event.target.value)} rows={6} required />
      </label>
      <fieldset className="field-stack" disabled={locked}>
        <legend>Map fields to CSV column headers</legend>
        {fields.map(field => <label key={field} className="field">
          <span>{labels[field]}{required.includes(field) ? ' (required)' : ''}</span>
          <input value={state.input.mapping[field] ?? ''} maxLength={80} required={required.includes(field)}
            onChange={event => controller.setColumn(field, event.target.value)} />
        </label>)}
      </fieldset>
      <div className="actions"><button className="button secondary" disabled={locked || state.phase === 'previewing'}>
        {state.phase === 'previewing' ? 'Preparing preview…' : 'Preview CSV'}
      </button></div>
    </form>}
    {state.review && <div className="field-stack">
      <p role="status">{state.review.records.length} records ready for review.</p>
      {state.review.possibleDuplicates.map(group => <fieldset className="field-stack" key={group.records[0]} disabled={locked}>
        <legend>Possible duplicates</legend>
        <p>CSV records {group.records.join(', ')}. Existing ledger matches: {group.existingMatchCount}.</p>
        {group.records.map(record => <label className="field" key={record}>
          <span>Decision for record {record}</span>
          <select value={state.decisions[record] ?? ''} onChange={event => {
            const action = event.target.value;
            if (action === 'keep' || action === 'skip') controller.decide(record, action);
          }}>
            <option value="" disabled>Choose Keep or Skip</option>
            <option value="keep">Keep</option>
            <option value="skip">Skip</option>
          </select>
        </label>)}
      </fieldset>)}
    </div>}
    {state.error && <p role="alert" className="error-message">{state.error}</p>}
    {state.completed && <p role="status">{state.completed.posted} imported. {state.completed.skipped} skipped.</p>}
    {state.phase === 'unresolved' && <div className="field-stack">
      <p>The import may have posted. Retry the original request or check your activity before starting over.</p>
      <label className="check"><input type="checkbox" checked={acknowledged}
        onChange={event => setAcknowledged(event.target.checked)} />I checked my activity and want to start a new review.</label>
    </div>}
    <div className="actions">
      {(state.review || state.phase === 'posting') && <button type="button" className="button primary"
        disabled={state.phase !== 'unresolved' && !canConfirm(state)} onClick={() => void controller.confirm()}>
        {state.phase === 'unresolved' ? 'Retry original import' : state.phase === 'posting' ? 'Importing…' : 'Confirm import'}
      </button>}
      {(state.review || state.completed) && <button type="button" className="button secondary"
        disabled={state.phase === 'posting' || (state.phase === 'unresolved' && !acknowledged)}
        onClick={() => { if (controller.startNew(acknowledged)) setAcknowledged(false); }}>
        Start new review
      </button>}
    </div>
  </section>;
}
