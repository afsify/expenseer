import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { formatQuoteAmount, previewManualFx } from '../../shared/m4/manual-fx.ts';
import type { ManualFxPreview, QuoteMinorDigits } from '../../shared/m4/manual-fx.ts';
import { api, errorMessage, RequestFailure, useRequest } from '../api.ts';
import { Status } from '../widgets.tsx';

type AccountOption = { id: string; name: string; currencyCode: string; minorDigits: QuoteMinorDigits };
type Pair = { id: string; sourceId: string; targetId: string; sourceCurrency: string; targetCurrency: string;
  sourceDigits: QuoteMinorDigits; targetDigits: QuoteMinorDigits; debitMinor: string; creditMinor: string;
  rateTargetMajorPerSourceMajor: string; rounded: boolean; draftOnly: true };
type Projection = { id: string; currencyCode: string; minorDigits: QuoteMinorDigits;
  openingMinor: string; projectedMinor: string; draftOnly: true };
type Overview = { draftOnly: true; items: Pair[]; projections: Projection[] };
type Quote = { source: AccountOption; target: AccountOption; value: ManualFxPreview };
type Attempt = { key: string; body: { sourceId: string; targetId: string; sourceAmount: string;
  rateTargetMajorPerSourceMajor: string; confirmedTargetAmount: string }; expected: Pair };
const path = '/fixture/foreign-transfer-drafts';

function projectedAmount(row: Projection): string {
  // A projection may exceed a single-record amount bound; preserve exact BigInt.
  if (![0, 1, 2, 3].includes(row.minorDigits) || !/^-?(?:0|[1-9][0-9]{0,19})$/.test(row.projectedMinor)) return 'Unavailable';
  const minor = BigInt(row.projectedMinor);
  const absolute = minor < 0n ? -minor : minor;
  const factor = 10n ** BigInt(row.minorDigits);
  return (minor < 0n ? '-' : '') + (absolute / factor)
    + (row.minorDigits ? '.' + (absolute % factor).toString().padStart(row.minorDigits, '0') : '');
}

export function ForeignTransferDrafts({ csrf, accounts, accountRevision }: {
  csrf: string; accounts: readonly AccountOption[]; accountRevision: number;
}) {
  const request = useRequest<Overview>(path, accountRevision);
  const data = request.data?.draftOnly === true ? request.data : undefined;
  const [sourceId, setSourceId] = useState('');
  const [targetId, setTargetId] = useState('');
  const [sourceAmount, setSourceAmount] = useState('');
  const [rate, setRate] = useState('');
  const [quote, setQuote] = useState<Quote | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Attempt | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const attemptRef = useRef<Attempt | null>(null);
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);

  const source = accounts.find(row => row.id === sourceId);
  const targets = accounts.filter(row => row.id !== sourceId && row.currencyCode !== source?.currencyCode);
  const target = targets.find(row => row.id === targetId);
  const ready = !!data && accounts.some(a => accounts.some(b => a.currencyCode !== b.currencyCode));
  const accountName = (id: string) => accounts.find(row => row.id === id)?.name ?? 'Loading account name…';

  function invalidate() { setQuote(null); setConfirmed(false); setError(''); setMessage(''); }
  function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (attemptRef.current || !source || !target) return;
    invalidate();
    try {
      const value = previewManualFx({ sourceAmount, sourceDigits: source.minorDigits, targetDigits: target.minorDigits,
        rateTargetMajorPerSourceMajor: rate });
      if (BigInt(value.sourceMinor) <= 0n || BigInt(value.targetMinor) <= 0n) throw new RangeError('Both fictional legs must be positive amounts.');
      setQuote({ source, target, value });
    } catch (failure) { setError(errorMessage(failure)); }
  }
  async function send(attempt: Attempt) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true); setError(''); setMessage('');
    try {
      const result = await api<Pair>(path, { method: 'POST', body: attempt.body, csrf, key: attempt.key,
        expectedStatus: 201, signal: controller.signal });
      if (controller.signal.aborted) return;
      if ((Object.keys(attempt.expected) as (keyof Pair)[]).some(key => result?.[key] !== attempt.expected[key])) {
        throw new Error('Fictional pair receipt was unexpected.');
      }
      attemptRef.current = null;
      setPending(null); setQuote(null); setConfirmed(false); setSourceAmount(''); setRate('');
      setMessage('Fictional transfer draft saved.');
      request.retry();
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof RequestFailure && [400, 401, 403, 404, 409, 422].includes(failure.status)) {
        attemptRef.current = null;
        setPending(null); setConfirmed(false); setQuote(null);
        setError(errorMessage(failure));
        request.retry();
      } else {
        setError('Could not confirm the fictional pair. Retry the original request with the same exact amounts and rate. If you leave this page, check saved drafts before creating another.');
      }
    } finally {
      if (active.current === controller) {
        active.current = null;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
  }
  function save() {
    if (!quote || !confirmed || attemptRef.current || busy) return;
    const { source, target, value } = quote;
    const key = crypto.randomUUID();
    const attempt: Attempt = {
      key, body: { sourceId: source.id, targetId: target.id, sourceAmount: value.sourceAmount,
        rateTargetMajorPerSourceMajor: value.rateTargetMajorPerSourceMajor, confirmedTargetAmount: value.targetAmount },
      expected: { id: key, sourceId: source.id, targetId: target.id, sourceCurrency: source.currencyCode,
        targetCurrency: target.currencyCode, sourceDigits: source.minorDigits, targetDigits: target.minorDigits,
        debitMinor: (-BigInt(value.sourceMinor)).toString(), creditMinor: value.targetMinor,
        rateTargetMajorPerSourceMajor: value.rateTargetMajorPerSourceMajor, rounded: value.rounded, draftOnly: true },
    };
    attemptRef.current = attempt;
    setPending(attempt);
    void send(attempt);
  }

  return <section className="panel field-stack" aria-label="Fictional paired transfer drafts">
    <div><h2>Fictional paired transfer drafts</h2><p>Rehearsal only. Enter a made-up manual rate in target units per one source unit.
      Confirm the exact quoted target before recording an immutable fictional pair. No actual transfer, live rate or INR posting occurs.</p></div>
    {!data ? <Status error={request.error || (request.data ? 'Unexpected transfer draft capability response.' : undefined)} retry={request.retry} /> : <>
      <h3>Per-account draft projections</h3>
      {data.projections.length ? <ul className="compact-list">{data.projections.map(row => <li key={row.id} className="field-stack">
        <strong>{accountName(row.id)}</strong><span>Projected draft amount: {projectedAmount(row)} {row.currencyCode}</span>
      </li>)}</ul> : <p>No fictional account drafts yet.</p>}
      <p>Each projection is in its own fictional currency. No combined balance.</p>
      <h3>Saved fictional pairs</h3>
      {data.items.length ? <ul className="compact-list">{data.items.map(row => <li key={row.id} className="field-stack">
        <strong>{accountName(row.sourceId)} → {accountName(row.targetId)}</strong>
        <span>Debit {formatQuoteAmount(BigInt(row.debitMinor), row.sourceDigits)} {row.sourceCurrency} · Credit {formatQuoteAmount(BigInt(row.creditMinor), row.targetDigits)} {row.targetCurrency}</span>
        <span>Manual rate {row.rateTargetMajorPerSourceMajor} {row.targetCurrency} per {row.sourceCurrency} · {row.rounded ? 'Rounded to target minor unit' : 'Exact'}</span>
      </li>)}</ul> : <p>No fictional paired drafts yet.</p>}
      {!ready && <p>Create two fictional account drafts in distinct currencies to preview a pair.</p>}
    </>}
    <form className="field-stack" onSubmit={preview}>
      <fieldset className="field-stack" disabled={!ready || !!pending || busy}>
        <legend>Preview a fictional pair</legend>
        <label><span>Source fictional account</span><select name="pairSource" value={sourceId} required
          onChange={event => { setSourceId(event.target.value); setTargetId(''); invalidate(); }}>
          <option value="">Choose source</option>{accounts.map(row => <option value={row.id} key={row.id}>{row.name} · {row.currencyCode}</option>)}
        </select></label>
        <label><span>Target fictional account</span><select name="pairTarget" value={targetId} required disabled={!source}
          onChange={event => { setTargetId(event.target.value); invalidate(); }}>
          <option value="">Choose target</option>{targets.map(row => <option value={row.id} key={row.id}>{row.name} · {row.currencyCode}</option>)}
        </select></label>
        <label><span>Source amount{source ? ' · ' + source.currencyCode : ''}</span>
          <input name="pairSourceAmount" inputMode="decimal" maxLength={22} value={sourceAmount} required
            onChange={event => { setSourceAmount(event.target.value); invalidate(); }} /></label>
        <label><span>Manual rate{source && target ? ' · ' + target.currencyCode + ' per ' + source.currencyCode : ''}</span>
          <input name="pairRate" inputMode="decimal" maxLength={22} value={rate} required
            onChange={event => { setRate(event.target.value); invalidate(); }} /></label>
        <button type="submit" className="button secondary" disabled={!source || !target || !sourceAmount || !rate}>Preview fictional pair</button>
      </fieldset>
    </form>
    {quote && <div className="field-stack" aria-label="Fictional transfer quote">
      <strong>Debit {quote.value.sourceAmount} {quote.source.currencyCode} · Credit {quote.value.targetAmount} {quote.target.currencyCode}</strong>
      <p>Manual rate {quote.value.rateTargetMajorPerSourceMajor} {quote.target.currencyCode} per {quote.source.currencyCode}. {quote.value.rounded ? 'Rounded once to the target minor unit.' : 'Exact conversion.'}</p>
      <label><input name="confirmPair" type="checkbox" checked={confirmed} disabled={!!pending || busy}
        onChange={event => setConfirmed(event.target.checked)} /> I confirm this exact fictional target amount.</label>
      <button type="button" className="button secondary" disabled={!confirmed || !!pending || busy} onClick={save}>Save fictional pair</button>
    </div>}
    {pending && !busy && <button type="button" className="button secondary" onClick={() => void send(pending)}>Retry original fictional pair</button>}
    {busy && <p role="status">Recording fictional pair…</p>}
    {error && <p role="alert" className="error-message">{error}</p>}
    {message && <p role="status">{message}</p>}
  </section>;
}
