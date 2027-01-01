import { useState } from 'react';
import type { FormEvent } from 'react';
import type { AccountKind } from '../../shared/contracts.ts';
import { parseQuoteAmount } from '../../shared/m4/manual-fx.ts';
import type { QuoteMinorDigits } from '../../shared/m4/manual-fx.ts';
import { useRequest, useSubmission } from '../api.ts';
import { accountLabels, Status } from '../widgets.tsx';
import { ForeignTransferDrafts } from './ForeignTransferDrafts.tsx';

type Currency = { code: string; minorDigits: QuoteMinorDigits };
type Draft = { id: string; name: string; kind: AccountKind; currencyCode: string;
  minorDigits: QuoteMinorDigits; openingMinor: string; openingAmount: string; draftOnly: true };
type DraftList = { draftOnly: true; currencies: Currency[]; items: Draft[] };

const path = '/fixture/foreign-account-drafts';
export function ForeignAccountDrafts({ csrf, enableTransfers = false }: { csrf: string; enableTransfers?: boolean }) {
  const request = useRequest<DraftList>(path);
  const submission = useSubmission(csrf);
  const [accountRevision, setAccountRevision] = useState(0);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<AccountKind>('cash');
  const [currencyCode, setCurrencyCode] = useState('');
  const [openingAmount, setOpeningAmount] = useState('');
  const [message, setMessage] = useState('');
  const [validation, setValidation] = useState('');
  const data = request.data?.draftOnly === true ? request.data : undefined;
  const unit = data?.currencies.find(row => row.code === currencyCode);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data || !unit || submission.busy) return;
    setValidation('');
    setMessage('');
    try { parseQuoteAmount(openingAmount, unit.minorDigits); }
    catch { setValidation('Enter an exact amount with up to ' + unit.minorDigits + ' decimal places.'); return; }
    void submission.submit<Draft>(path, 'POST', { name, kind, currencyCode, openingAmount }, draft => {
      if (draft.draftOnly !== true) { setValidation('Unexpected draft response. Refresh the draft list.'); return; }
      setName('');
      setOpeningAmount('');
      setMessage('Fictional account draft created.');
      request.retry();
      setAccountRevision(value => value + 1);
    });
  }

  return <><section className="panel field-stack" aria-label="Fictional currency account drafts">
    <div><h2>Fictional currency account drafts</h2><p>Rehearsal only. These are invented Qxx currency units, not real accounts,
      money, transfers or balances. The INR ledger and exports are unchanged.</p></div>
    {!data ? <Status error={request.error || (request.data ? 'Unexpected draft capability response.' : undefined)} retry={request.retry} /> : <>
      {data.items.length ? <ul className="compact-list">{data.items.map(row => <li key={row.id} className="field-stack">
        <strong>{row.name}</strong><span>{accountLabels[row.kind]} · {row.currencyCode} · {row.minorDigits} decimals</span>
        <span>Opening draft amount: {row.openingAmount} {row.currencyCode}</span>
      </li>)}</ul> : <p>No fictional account drafts yet.</p>}
      <form className="field-stack" onSubmit={submit}>
        <fieldset className="field-stack" disabled={submission.busy}>
          <legend>Create a fictional account draft</legend>
          <label><span>Draft name</span><input name="draftName" value={name} onChange={event => setName(event.target.value)}
            required maxLength={80} /></label>
          <label><span>Account type</span><select name="draftKind" value={kind} onChange={event => setKind(event.target.value as AccountKind)}>
            {Object.entries(accountLabels).map(([key, label]) => <option value={key} key={key}>{label}</option>)}</select></label>
          <label><span>Fictional currency</span><select name="draftCurrency" value={currencyCode}
            onChange={event => { setCurrencyCode(event.target.value); setOpeningAmount(''); setValidation(''); }} required>
            <option value="">Choose a fictional unit</option>
            {data.currencies.map(row => <option value={row.code} key={row.code}>{row.code} ({row.minorDigits} decimals)</option>)}
          </select></label>
          <label><span>Opening draft amount{unit ? ' · ' + unit.code + ' · ' + unit.minorDigits + ' decimals' : ''}</span>
            <input name="draftOpening" inputMode="decimal" value={openingAmount} maxLength={22}
              onChange={event => setOpeningAmount(event.target.value)} required disabled={!unit} /></label>
          <button type="submit" className="button secondary" disabled={!unit || !name.trim() || !openingAmount || submission.busy}>
            {submission.busy ? 'Creating draft…' : 'Create fictional draft'}
          </button>
        </fieldset>
      </form>
      {validation && <p role="alert" className="error-message">{validation}</p>}
      {submission.error && <p role="alert" className="error-message">{submission.error} If the request was interrupted, retry the unchanged draft or refresh the list before creating another.</p>}
    </>}
    {message && <p role="status">{message}</p>}
  </section>
    {enableTransfers && <ForeignTransferDrafts csrf={csrf} accounts={data?.items ?? []} accountRevision={accountRevision} />}
  </>;
}
