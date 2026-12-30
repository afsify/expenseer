import { useState } from 'react';
import { labelLimits } from '../../shared/labels.ts';
import type { TransactionLabels } from '../../shared/labels.ts';
import { useRequest, useSubmission } from '../api.ts';
import { Status } from '../widgets.tsx';

export function TransactionLabelEditor({ transactionId, csrf, revision, changed }: {
  transactionId: string; csrf: string; revision: number; changed: () => void;
}) {
  const path = '/transactions/' + transactionId + '/labels';
  const result = useRequest<TransactionLabels>(path, revision);
  const write = useSubmission(csrf);
  const [name, setName] = useState('');
  const [selected, setSelected] = useState('');
  const state = result.data;
  if (!state) return <Status error={result.error} retry={result.retry} pending="Loading labels…" />;
  const attached = state.labels.filter(label => label.attached);
  const available = state.labels.filter(label => !label.attached);

  function assign(labelId: string, attach: boolean, version: number) {
    void write.submit(path, 'PATCH', { labelId, attached: attach, version }, () => {
      setSelected('');
      result.retry();
      changed();
    });
  }

  return <section className="field-stack" aria-label="Transaction labels">
    <h3>Labels</h3>
    {attached.length === 0 && <p>No labels attached.</p>}
    {attached.length > 0 && <ul className="compact-list">{attached.map(label => <li key={label.id}>
      <span>{label.name}</span>
      {!state.voided && <button type="button" className="text-button" disabled={write.busy}
        aria-label={'Remove label ' + label.name} onClick={() => assign(label.id, false, state.version)}>Remove</button>}
    </li>)}</ul>}
    {state.voided ? <p>Labels are read-only on voided transactions.</p> : <>
      <form className="field-stack" onSubmit={event => {
        event.preventDefault();
        if (available.some(label => label.id === selected)) assign(selected, true, state.version);
      }}>
        <label className="field"><span>Existing label</span>
          <select value={selected} onChange={event => setSelected(event.target.value)} required>
            <option value="">Choose a label</option>
            {available.map(label => <option key={label.id} value={label.id}>{label.name}</option>)}
          </select>
        </label>
        <button className="button secondary" disabled={write.busy || !selected || attached.length >= labelLimits.transaction}>
          Attach label
        </button>
        {attached.length >= labelLimits.transaction && <p>This transaction has reached its label limit.</p>}
      </form>
      <form className="field-stack" onSubmit={event => {
        event.preventDefault();
        if (!name.trim()) return;
        void write.submit('/labels', 'POST', { name }, () => { setName(''); result.retry(); });
      }}>
        <label className="field"><span>New workspace label</span>
          <input value={name} onChange={event => setName(event.target.value)} maxLength={labelLimits.name} required />
        </label>
        <button className="button secondary" disabled={write.busy || !name.trim() || state.labels.length >= labelLimits.workspace}>
          Create label
        </button>
        {state.labels.length >= labelLimits.workspace && <p>This workspace has reached its label limit.</p>}
      </form>
    </>}
    {write.error && <div className="field-stack">
      <p role="alert" className="error-message">{write.error}</p>
      <button type="button" className="text-button" onClick={result.retry}>Refresh labels</button>
    </div>}
  </section>;
}
