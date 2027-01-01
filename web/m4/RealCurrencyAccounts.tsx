import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { accountKinds } from '../../shared/contracts.ts';
import type { AccountKind } from '../../shared/contracts.ts';
import { formatQuoteAmount, parseQuoteAmount } from '../../shared/m4/manual-fx.ts';
import { api, errorMessage, RequestFailure, useRequest } from '../api.ts';
import { accountLabels, Status } from '../widgets.tsx';
import { PersonalCsvDownload } from '../m2/PersonalCsvDownload.tsx';
import { PersonalXlsxDownload } from '../m3/PersonalXlsxDownload.tsx';

const precision = { AED: 2, EUR: 2, GBP: 2, JPY: 0, KWD: 3, USD: 2 } as const;
type Code = keyof typeof precision;
type Opening = { id: string; name: string; kind: AccountKind; currencyCode: Code; minorDigits: 0|2|3;
  openingMinor: string; openingAmount: string; version: number; archivedAt: string|null };
type Body = { name: string; kind: AccountKind; currencyCode: Code; openingAmount: string };
type Attempt = { key: string; body: Body; expected: Opening; uncertain: boolean };
const path = '/foreign-accounts';
const filename = 'expenseer-personal-currency-v2.json';
const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const code = (value: unknown): value is Code => typeof value === 'string' && Object.hasOwn(precision, value);
function isOpening(value: unknown): value is Opening {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<Opening>;
  if (typeof row.id !== 'string' || !idPattern.test(row.id) || typeof row.name !== 'string' || !row.name.trim()
      || !row.kind || !accountKinds.includes(row.kind) || !code(row.currencyCode) || row.minorDigits !== precision[row.currencyCode]
      || typeof row.openingMinor !== 'string' || typeof row.openingAmount !== 'string'
      || typeof row.version !== 'number' || !Number.isInteger(row.version) || row.version < 1
      || !(row.archivedAt === null || typeof row.archivedAt === 'string' && Number.isFinite(Date.parse(row.archivedAt)))) return false;
  try {
    const amount = parseQuoteAmount(row.openingAmount, row.minorDigits);
    return amount.toString() === row.openingMinor && formatQuoteAmount(amount, row.minorDigits) === row.openingAmount;
  } catch { return false; }
}
function list(value: unknown): Opening[] | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as { openingAccountsOnly?: unknown; items?: unknown };
  if (raw.openingAccountsOnly !== true || !Array.isArray(raw.items) || raw.items.length > 1000
      || !raw.items.every(isOpening) || new Set(raw.items.map(row => row.id)).size !== raw.items.length) return undefined;
  return raw.items;
}
const definitive = new Set(['invalid_input','invalid_json','origin_denied','csrf_denied','sign_in_required','workspace_required',
  'not_found','name_in_use','account_bound_exceeded','currency_unavailable','currency_export_unavailable','rate_limited']);

export function RealCurrencyAccounts({ csrf, visible, legacyCsv, legacyXlsx }: {
  csrf: string; visible: boolean; legacyCsv: boolean; legacyXlsx: boolean;
}) {
  const request = useRequest<unknown>(path);
  const data = list(request.data);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<AccountKind>('cash');
  const [currency, setCurrency] = useState('');
  const [amount, setAmount] = useState('');
  const [pending, setPending] = useState<Attempt|null>(null);
  const attempt = useRef<Attempt|null>(null);
  const write = useRef<AbortController|null>(null);
  const download = useRef<AbortController|null>(null);
  const [busy, setBusy] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [exportError, setExportError] = useState('');
  const [exportNotice, setExportNotice] = useState('');
  useLayoutEffect(() => () => { write.current?.abort(); download.current?.abort(); }, []);
  useLayoutEffect(() => {
    if (!visible) { download.current?.abort(); download.current = null; setDownloading(false); setExportNotice(''); }
  }, [visible]);
  const unit = code(currency) ? precision[currency] : undefined;

  async function send(original: Attempt) {
    if (write.current || attempt.current !== original) return;
    const task = new AbortController();
    write.current = task;
    setBusy(true); setError(''); setNotice(''); setExportNotice('');
    try {
      const receipt = await api<unknown>(path, { method: 'POST', body: original.body, csrf, key: original.key, expectedStatus: 201, signal: task.signal });
      if (task.signal.aborted) return;
      if (!isOpening(receipt) || (Object.keys(original.expected) as (keyof Opening)[]).some(k => receipt[k] !== original.expected[k])) {
        throw new Error('Unexpected currency account receipt.');
      }
      attempt.current = null; setPending(null);
      setName(''); setAmount(''); setNotice('Currency opening account saved.');
      request.retry();
    } catch (failure) {
      if (task.signal.aborted) return;
      if (!original.uncertain && failure instanceof RequestFailure && failure.status >= 400 && failure.status < 500 && definitive.has(failure.code)) {
        attempt.current = null; setPending(null);
        setError(errorMessage(failure)); request.retry();
      } else {
        original.uncertain = true;
        setError('Could not confirm this currency account. Retry the same request; do not create another until confirmed. Leaving or reloading the workspace clears this temporary retry state; check the account list first.');
      }
    } finally {
      if (write.current === task) {
        write.current = null;
        if (!task.signal.aborted) setBusy(false);
      }
    }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data || attempt.current || !code(currency) || !name.trim()) return;
    setError(''); setNotice('');
    const digits = precision[currency];
    let minor: bigint;
    try { minor = parseQuoteAmount(amount, digits); }
    catch { setError('Enter an exact signed amount with up to ' + digits + ' decimal places.'); return; }
    const key = crypto.randomUUID();
    const body: Body = { name: name.trim(), kind, currencyCode: currency, openingAmount: amount };
    const expected: Opening = { id: key, name: body.name, kind, currencyCode: currency, minorDigits: digits,
      openingMinor: minor.toString(), openingAmount: formatQuoteAmount(minor, digits), version: 1, archivedAt: null };
    const original: Attempt = { key, body, expected, uncertain: false };
    attempt.current = original; setPending(original);
    void send(original);
  }
  async function exportJson() {
    if (download.current || attempt.current || !visible || !data) return;
    const task = new AbortController();
    download.current = task;
    setDownloading(true); setExportError(''); setExportNotice('');
    try {
      const response = await fetch('/api/v1/exports/personal-currency-v2.json', {
        headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: task.signal,
      });
      if (task.signal.aborted) return;
      if (response.status === 401) { window.dispatchEvent(new Event('expenseer-session-expired')); return; }
      if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') ?? '')
          || response.headers.get('content-disposition') !== 'attachment; filename="' + filename + '"') {
        throw new Error('A complete currency-aware export is unavailable. No partial file was downloaded.');
      }
      const file = await response.blob();
      if (!file.size || file.size > 32 * 1024 * 1024) throw new Error('Invalid currency-aware export.');
      const payload = JSON.parse(await file.text()) as { format?: unknown; inrLedger?: { currencyCode?: unknown; minorDigits?: unknown; accounts?: unknown; categories?: unknown; transactions?: unknown }; foreignOpeningAccounts?: unknown };
      if (payload?.format !== 'personal-currency-v2' || payload.inrLedger?.currencyCode !== 'INR' || payload.inrLedger.minorDigits !== 2
          || !Array.isArray(payload.inrLedger.accounts) || !Array.isArray(payload.inrLedger.categories) || !Array.isArray(payload.inrLedger.transactions)
          || !Array.isArray(payload.foreignOpeningAccounts)) throw new Error('Invalid currency-aware export.');
      if (task.signal.aborted) return;
      const url = URL.createObjectURL(file);
      const link = document.createElement('a');
      try { link.href = url; link.download = filename; document.body.append(link); link.click(); }
      finally { link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000); }
      setExportNotice('Currency-aware JSON download started.');
    } catch (failure) {
      if (!task.signal.aborted) setExportError(errorMessage(failure));
    } finally {
      if (download.current === task) { download.current = null; if (!task.signal.aborted) setDownloading(false); }
    }
  }

  return <>
    <section className="panel field-stack" aria-label="Currency opening accounts">
      <div><h2>Currency opening accounts</h2><p>Release rehearsal only. Accounts use real currency codes and exact signed opening amounts.
        These are opening records, not current balances. No exchange, transfer, payment or posting is performed. The INR ledger stays separate.</p></div>
      {!data ? <Status error={request.error || (request.data ? 'Unexpected currency account response.' : undefined)} retry={request.retry} /> : <>
        {data.length ? <ul className="compact-list">{data.map(row => <li key={row.id} className="field-stack">
          <strong>{row.name}</strong><span>{accountLabels[row.kind]} · {row.currencyCode} · {row.minorDigits} decimals{row.archivedAt ? ' · Archived' : ''}</span>
          <span>Opening amount: {row.openingAmount} {row.currencyCode}</span>
        </li>)}</ul> : <p>No currency opening accounts yet.</p>}
        <form className="field-stack" onSubmit={submit}>
          <fieldset className="field-stack" disabled={busy || pending !== null || downloading}>
            <legend>Create currency opening account</legend>
            <label><span>Account name</span><input name="currencyName" value={name} onChange={event => setName(event.target.value)} required maxLength={80} /></label>
            <label><span>Account type</span><select name="currencyKind" value={kind} onChange={event => setKind(event.target.value as AccountKind)}>
              {Object.entries(accountLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select></label>
            <label><span>Currency</span><select name="currencyCode" value={currency} onChange={event => { setCurrency(event.target.value); setAmount(''); setError(''); }} required>
              <option value="">Choose a currency</option>{Object.entries(precision).map(([key, decimals]) => <option key={key} value={key}>{key} ({decimals} decimals)</option>)}
            </select></label>
            <label><span>Signed opening amount{unit !== undefined ? ' · ' + currency + ' · ' + unit + ' decimals' : ''}</span><input name="currencyOpening" inputMode="decimal"
              value={amount} onChange={event => setAmount(event.target.value)} maxLength={22} required disabled={unit === undefined} /></label>
            <button type="submit" className="button secondary" disabled={unit === undefined || !name.trim() || !amount}>Create currency account</button>
          </fieldset>
        </form>
      </>}
      {pending && <div className="field-stack"><p>Unconfirmed request: {pending.expected.name} · {pending.expected.openingAmount} {pending.expected.currencyCode}</p>
        <button type="button" className="button secondary" disabled={busy} onClick={() => void send(pending)}>{busy ? 'Confirming…' : 'Retry same currency account'}</button></div>}
      {notice && <p role="status">{notice}</p>}{error && <p role="alert" className="error-message">{error}</p>}
    </section>
    <section className="panel field-stack" aria-label="Currency-aware ledger export">
      <div><h2>Export currency-aware ledger</h2><p>Versioned JSON includes INR accounts, categories, transactions and separate foreign opening accounts.
        Exact minor amounts are strings. This is not a full application backup or import file.</p></div>
      <button type="button" className="button secondary" disabled={!data || pending !== null || busy || downloading} onClick={() => void exportJson()}>
        {downloading ? 'Preparing JSON…' : 'Download currency-aware JSON'}</button>
      {exportNotice && <p role="status">{exportNotice}</p>}{exportError && <p role="alert" className="error-message">{exportError}</p>}
      {data && data.length > 0 && <p>Personal CSV and XLSX cannot include these foreign opening accounts. Use the currency-aware JSON instead.</p>}
      {!data && <p>Legacy CSV and XLSX are unavailable until the opening-account list is verified.</p>}
    </section>
    {visible && data?.length === 0 && pending === null && !busy && legacyCsv && <PersonalCsvDownload />}
    {visible && data?.length === 0 && pending === null && !busy && legacyXlsx && <PersonalXlsxDownload />}
  </>;
}
