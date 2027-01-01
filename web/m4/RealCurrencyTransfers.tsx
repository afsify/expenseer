import { useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { accountKinds } from '../../shared/contracts.ts';
import type { AccountKind } from '../../shared/contracts.ts';
import { formatQuoteAmount, parseQuoteAmount, previewManualFx } from '../../shared/m4/manual-fx.ts';
import { api, errorMessage, RequestFailure, useRequest } from '../api.ts';
import { accountLabels, Status } from '../widgets.tsx';

const precision = { AED: 2, EUR: 2, GBP: 2, JPY: 0, KWD: 3, USD: 2 } as const;
type Code = keyof typeof precision;
type Opening = { id: string; name: string; kind: AccountKind; currencyCode: Code; minorDigits: 0|2|3;
  openingMinor: string; openingAmount: string; version: number; archivedAt: string|null };
type Body = { name: string; kind: AccountKind; currencyCode: Code; openingAmount: string };
type OpeningAttempt = { kind: 'opening'; endpoint: typeof path | '/foreign-accounts-v3'; key: string; body: Body; expected: Opening; uncertain: boolean };
const path = '/foreign-accounts';
const filename = 'expenseer-personal-currency-v3.json';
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
  'not_found','name_in_use','account_bound_exceeded','currency_unavailable','currency_export_unavailable','currency_v3_export_required','currency_v3_export_unavailable','invalid_fx_quote','currency_mismatch','archived_account','transfer_bound_exceeded','rate_limited']);


type Pair = {
  id: string; sourceId: string; targetId: string; sourceCurrency: Code; targetCurrency: Code;
  sourceDigits: 0|2|3; targetDigits: 0|2|3; debitMinor: string; creditMinor: string;
  rateTargetMajorPerSourceMajor: string; rounded: boolean; occurredAt: string; recordedAt: string;
};
type Projection = { accountId: string; currencyCode: Code; minorDigits: 0|2|3; openingMinor: string; transferDeltaMinor: string; projectedMinor: string };
type Overview = { items: Pair[]; projections: Projection[] };
type Quote = ReturnType<typeof previewManualFx> & { sourceId: string; targetId: string; sourceCurrency: Code; targetCurrency: Code; previewOnly: true };
type TransferBody = { sourceId: string; targetId: string; sourceAmount: string; rateTargetMajorPerSourceMajor: string; confirmedTargetAmount: string; occurredAt: string };
type TransferAttempt = { kind: 'transfer'; key: string; body: TransferBody; expected: Omit<Pair,'recordedAt'>; uncertain: boolean };
type Attempt = OpeningAttempt | TransferAttempt;
const pairPath = '/foreign-transfers';
const date = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const exactInteger = (value: unknown): value is string => typeof value === 'string' && /^(?:0|-?[1-9][0-9]{0,19})(?![\\s\\S])/.test(value);
function pairValid(raw: unknown): raw is Pair {
  if (!raw || typeof raw !== 'object') return false;
  const row = raw as Partial<Pair>;
  if (typeof row.id !== 'string' || !idPattern.test(row.id) || typeof row.sourceId !== 'string' || !idPattern.test(row.sourceId)
      || typeof row.targetId !== 'string' || !idPattern.test(row.targetId) || row.sourceId === row.targetId
      || !code(row.sourceCurrency) || !code(row.targetCurrency) || row.sourceCurrency === row.targetCurrency
      || row.sourceDigits !== precision[row.sourceCurrency] || row.targetDigits !== precision[row.targetCurrency]
      || !exactInteger(row.debitMinor) || BigInt(row.debitMinor) >= 0n || !exactInteger(row.creditMinor) || BigInt(row.creditMinor) <= 0n
      || typeof row.rateTargetMajorPerSourceMajor !== 'string' || typeof row.rounded !== 'boolean' || !date(row.occurredAt) || !date(row.recordedAt)) return false;
  try {
    const preview = previewManualFx({sourceAmount:formatQuoteAmount(-BigInt(row.debitMinor), row.sourceDigits),
      sourceDigits:row.sourceDigits,targetDigits:row.targetDigits,rateTargetMajorPerSourceMajor:row.rateTargetMajorPerSourceMajor});
    return preview.targetMinor === row.creditMinor && preview.rounded === row.rounded;
  } catch { return false; }
}
function overview(raw: unknown, accounts: Opening[]): Overview | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const data = raw as Partial<Overview>;
  if (!Array.isArray(data.items) || data.items.length > 1000 || !data.items.every(pairValid)
      || new Set(data.items.map(row=>row.id)).size !== data.items.length || !Array.isArray(data.projections)
      || data.projections.length !== accounts.length) return undefined;
  const byId=new Map(accounts.map(row=>[row.id,row]));
  const deltas=new Map(accounts.map(row=>[row.id,0n]));
  for(const row of data.items){
    const source=byId.get(row.sourceId), target=byId.get(row.targetId);
    if(!source||!target||source.currencyCode!==row.sourceCurrency||target.currencyCode!==row.targetCurrency) return undefined;
    deltas.set(source.id,deltas.get(source.id)!+BigInt(row.debitMinor));
    deltas.set(target.id,deltas.get(target.id)!+BigInt(row.creditMinor));
  }
  if(new Set(data.projections.map(row=>row?.accountId)).size!==accounts.length) return undefined;
  for(const row of data.projections){
    if(!row||typeof row!=='object') return undefined;
    const account=byId.get(row.accountId), delta=deltas.get(row.accountId);
    if(!account||delta===undefined||row.currencyCode!==account.currencyCode||row.minorDigits!==account.minorDigits
      ||row.openingMinor!==account.openingMinor||row.transferDeltaMinor!==delta.toString()
      ||row.projectedMinor!==(BigInt(account.openingMinor)+delta).toString()) return undefined;
  }
  return {items:data.items,projections:data.projections};
}
function projectedAmount(row: Projection) {
  const value=BigInt(row.projectedMinor), abs=value<0n?-value:value, factor=10n**BigInt(row.minorDigits);
  return (value<0n?'-':'')+(abs/factor).toString()+(row.minorDigits?'.'+(abs%factor).toString().padStart(row.minorDigits,'0'):'');
}
export function RealCurrencyTransfers({ csrf, visible, admissionV3 }: {
  csrf: string; visible: boolean; admissionV3: boolean;
}) {
  const request = useRequest<unknown>(path);
  const data = list(request.data);
  const pairsRequest = useRequest<unknown>(pairPath);
  const pairs = data ? overview(pairsRequest.data,data) : undefined;
  const [sourceId,setSourceId]=useState('');
  const [targetId,setTargetId]=useState('');
  const [sourceAmount,setSourceAmount]=useState('');
  const [rate,setRate]=useState('');
  const [quote,setQuote]=useState<Quote|null>(null);
  const [confirmed,setConfirmed]=useState(false);
  const quoting=useRef<AbortController|null>(null);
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
  useLayoutEffect(() => () => { write.current?.abort(); download.current?.abort(); quoting.current?.abort(); }, []);
  useLayoutEffect(() => {
    if (!visible) { download.current?.abort(); download.current = null; setDownloading(false); setExportNotice(''); quoting.current?.abort(); quoting.current=null; if(!write.current)setBusy(false); setQuote(null);setConfirmed(false); }
  }, [visible]);
  const unit = code(currency) ? precision[currency] : undefined;
  const activeAccounts=data?.filter(row=>!row.archivedAt)??[];
  const source=activeAccounts.find(row=>row.id===sourceId);
  const targets=activeAccounts.filter(row=>row.currencyCode!==source?.currencyCode&&row.id!==sourceId);
  const target=targets.find(row=>row.id===targetId);
  const ready=!!pairs&&activeAccounts.some(a=>activeAccounts.some(b=>a.currencyCode!==b.currencyCode));
  const blocked=busy||pending!==null||downloading;
  const refresh=()=>{request.retry();pairsRequest.retry();setQuote(null);setConfirmed(false);};
  const invalidate=()=>{setQuote(null);setConfirmed(false);setError('');setNotice('');};

  async function send(original: Attempt) {
    if (write.current || attempt.current !== original) return;
    const task = new AbortController();
    write.current = task;
    setBusy(true); setError(''); setNotice(''); setExportNotice('');
    try {
      const receipt = await api<unknown>(original.kind==='opening'?original.endpoint:pairPath, { method: 'POST', body: original.body, csrf, key: original.key, expectedStatus: 201, signal: task.signal });
      if (task.signal.aborted) return;
      if(original.kind==='opening') {
        if(!isOpening(receipt)||(Object.keys(original.expected) as (keyof Opening)[]).some(k=>receipt[k]!==original.expected[k])) throw new Error('Unexpected currency account receipt.');
        setName('');setAmount('');setNotice('Currency opening account saved.');
      } else {
        if(!pairValid(receipt)||(Object.keys(original.expected) as (keyof typeof original.expected)[]).some(k=>receipt[k]!==original.expected[k])) throw new Error('Unexpected transfer record receipt.');
        setSourceAmount('');setRate('');setNotice('Foreign transfer record saved.');
      }
      attempt.current=null;setPending(null);refresh();
    } catch (failure) {
      if (task.signal.aborted) return;
      if (!original.uncertain && failure instanceof RequestFailure && failure.status >= 400 && failure.status < 500 && definitive.has(failure.code)) {
        attempt.current = null; setPending(null);
        setError(errorMessage(failure)); refresh();
      } else {
        original.uncertain = true;
        setError('Could not confirm this ' + (original.kind==='opening'?'currency account':'transfer record') + '. Retry the same request; do not create another until confirmed. Leaving or reloading the workspace clears this temporary retry state; check saved records first.');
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
    if (!data || !pairs || (!admissionV3 && pairs.items.length) || blocked || attempt.current || !code(currency) || !name.trim()) return;
    setError(''); setNotice('');
    const digits = precision[currency];
    let minor: bigint;
    try { minor = parseQuoteAmount(amount, digits); }
    catch { setError('Enter an exact signed amount with up to ' + digits + ' decimal places.'); return; }
    const key = crypto.randomUUID();
    const body: Body = { name: name.trim(), kind, currencyCode: currency, openingAmount: amount };
    const expected: Opening = { id: key, name: body.name, kind, currencyCode: currency, minorDigits: digits,
      openingMinor: minor.toString(), openingAmount: formatQuoteAmount(minor, digits), version: 1, archivedAt: null };
    const original: Attempt = { kind:'opening',endpoint:admissionV3?'/foreign-accounts-v3':path,key, body, expected, uncertain: false };
    attempt.current = original; setPending(original);
    void send(original);
  }
  async function exportJson() {
    if (download.current || attempt.current || !visible || !data || !pairs || busy) return;
    const task = new AbortController();
    download.current = task;
    setDownloading(true); setExportError(''); setExportNotice('');
    try {
      const response = await fetch('/api/v1/exports/personal-currency-v3.json', {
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
      const payload = JSON.parse(await file.text()) as { format?: unknown; inrLedger?: { currencyCode?: unknown; minorDigits?: unknown; accounts?: unknown; categories?: unknown; transactions?: unknown }; foreignOpeningAccounts?: unknown; foreignTransferRecords?:unknown;foreignAccountProjections?:unknown };
      if (payload?.format !== 'personal-currency-v3' || payload.inrLedger?.currencyCode !== 'INR' || payload.inrLedger.minorDigits !== 2
          || !Array.isArray(payload.inrLedger.accounts) || !Array.isArray(payload.inrLedger.categories) || !Array.isArray(payload.inrLedger.transactions)
          || !Array.isArray(payload.foreignOpeningAccounts) || !Array.isArray(payload.foreignTransferRecords) || !Array.isArray(payload.foreignAccountProjections)) throw new Error('Invalid currency-aware export.');
      const exportedOpenings: unknown[] = payload.foreignOpeningAccounts.map(raw=>{
        if(!raw||typeof raw!=='object')return null;
        const item=raw as Partial<Opening>;
        if(!code(item.currencyCode)||item.minorDigits!==precision[item.currencyCode]||!exactInteger(item.openingMinor))return null;
        try{return {...item,openingAmount:formatQuoteAmount(BigInt(item.openingMinor),item.minorDigits)};}catch{return null;}
      });
      const validated=list({openingAccountsOnly:true,items:exportedOpenings});
      if(!validated||!overview({items:payload.foreignTransferRecords,projections:payload.foreignAccountProjections},validated))throw new Error('Invalid currency-aware export.');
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

  async function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!source||!target||!ready||blocked||attempt.current||quoting.current) return;
    invalidate();
    const task=new AbortController();quoting.current=task;setBusy(true);
    try {
      const local=previewManualFx({sourceAmount,sourceDigits:source.minorDigits,targetDigits:target.minorDigits,rateTargetMajorPerSourceMajor:rate});
      if(BigInt(local.sourceMinor)<=0n||BigInt(local.targetMinor)<=0n) throw new RangeError('Both amounts must be positive.');
      const expected:Quote={...local,sourceId:source.id,targetId:target.id,sourceCurrency:source.currencyCode,targetCurrency:target.currencyCode,previewOnly:true};
      const actual=await api<Quote>(pairPath+'/quote',{method:'POST',csrf,expectedStatus:200,signal:task.signal,
        body:{sourceId:source.id,targetId:target.id,sourceAmount,rateTargetMajorPerSourceMajor:rate}});
      if(task.signal.aborted||quoting.current!==task)return;
      if((Object.keys(expected) as (keyof Quote)[]).some(key=>actual?.[key]!==expected[key]))throw new Error('Unexpected manual quote.');
      setQuote(expected);
    }catch(failure){if(!task.signal.aborted)setError(errorMessage(failure));}
    finally {if(quoting.current===task){quoting.current=null;if(!task.signal.aborted)setBusy(false);}}
  }
  function savePair(){
    if(!quote||!confirmed||!pairs||blocked||attempt.current||!source||!target||source.id!==quote.sourceId||target.id!==quote.targetId)return;
    const key=crypto.randomUUID(), occurredAt=new Date().toISOString();
    const original:TransferAttempt={kind:'transfer',key,uncertain:false,
      body:{sourceId:quote.sourceId,targetId:quote.targetId,sourceAmount:quote.sourceAmount,
        rateTargetMajorPerSourceMajor:quote.rateTargetMajorPerSourceMajor,confirmedTargetAmount:quote.targetAmount,occurredAt},
      expected:{id:key,sourceId:quote.sourceId,targetId:quote.targetId,sourceCurrency:quote.sourceCurrency,targetCurrency:quote.targetCurrency,
        sourceDigits:source.minorDigits,targetDigits:target.minorDigits,debitMinor:(-BigInt(quote.sourceMinor)).toString(),creditMinor:quote.targetMinor,
        rateTargetMajorPerSourceMajor:quote.rateTargetMajorPerSourceMajor,rounded:quote.rounded,occurredAt}};
    attempt.current=original;setPending(original);void send(original);
  }

  return <>
    <section className="panel field-stack" aria-label="Currency opening accounts">
      <div><h2>Currency opening accounts</h2><p>Release rehearsal only. Accounts use real currency codes and exact signed opening amounts. These are opening records, not bank balances. No actual exchange, payment or funds movement is performed. The INR ledger stays separate.</p></div>
      {!data ? <Status error={request.error || (request.data ? 'Unexpected currency account response.' : undefined)} retry={request.retry} /> : <>
        {data.length ? <ul className="compact-list">{data.map(row => <li key={row.id} className="field-stack">
          <strong>{row.name}</strong><span>{accountLabels[row.kind]} · {row.currencyCode} · {row.minorDigits} decimals{row.archivedAt ? ' · Archived' : ''}</span>
          <span>Opening amount: {row.openingAmount} {row.currencyCode}</span>
        </li>)}</ul> : <p>No currency opening accounts yet.</p>}
        {!admissionV3 && pairs?.items.length ? <p>New currency opening accounts are held after the first pair until coordinated version 3 account admission is available.</p> : <form className="field-stack" onSubmit={submit}>
          <fieldset className="field-stack" disabled={blocked || !pairs}>
            <legend>Create currency opening account</legend>
            {admissionV3&&<p>New accounts are recorded only when a complete version 3 ledger export remains available.</p>}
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
        </form>}
      </>}
      {pending && <div className="field-stack"><p>Unconfirmed {pending.kind==='opening'?'currency account':'transfer record'} request. Review the saved records before starting another after sign-out or reload.</p>
        <button type="button" className="button secondary" disabled={busy} onClick={() => void send(pending)}>{busy ? 'Confirming…' : 'Retry same request'}</button></div>}
      {notice && <p role="status">{notice}</p>}{error && <p role="alert" className="error-message">{error}</p>}
    </section>

    <section className="panel field-stack" aria-label="Foreign transfer records">
      <div><h2>Foreign transfer records</h2><p>Manual accounting records only. Enter target units per one source unit. Confirm the exact target and record both legs; no bank transfer or live exchange rate is used.</p></div>
      {!pairs ? <Status error={pairsRequest.error || (data&&pairsRequest.data ? 'Account and transfer snapshots differ. Refresh both before proceeding.' : undefined)} retry={refresh}/> : <>
        <button type="button" className="button secondary" disabled={blocked} onClick={refresh}>Refresh foreign records</button>
        <h3>Separate account projections</h3><p>Projected accounting amounts only, not bank balances. Each is in its own currency; no combined total.</p>
        <ul className="compact-list">{pairs.projections.map(row=><li key={row.accountId} className="field-stack"><strong>{data?.find(account=>account.id===row.accountId)?.name}</strong><span>Projected amount: {projectedAmount(row)} {row.currencyCode}</span></li>)}</ul>
        <h3>Saved foreign transfer records</h3>{pairs.items.length ? <ul className="compact-list">{pairs.items.map(row=><li key={row.id} className="field-stack">
          <strong>{data?.find(account=>account.id===row.sourceId)?.name} → {data?.find(account=>account.id===row.targetId)?.name}</strong>
          <span>Debit {formatQuoteAmount(BigInt(row.debitMinor),row.sourceDigits)} {row.sourceCurrency} · Credit {formatQuoteAmount(BigInt(row.creditMinor),row.targetDigits)} {row.targetCurrency}</span>
          <span>Manual rate {row.rateTargetMajorPerSourceMajor} {row.targetCurrency} per {row.sourceCurrency} · {row.rounded?'Rounded once':'Exact'}</span><span>Occurred: {row.occurredAt}</span>
        </li>)}</ul>:<p>No foreign transfer records yet.</p>}
        {!ready&&<p>Create two active opening accounts with distinct foreign currency codes first.</p>}
      </>}
      <form className="field-stack" onSubmit={preview}>
        <fieldset className="field-stack" disabled={!ready||blocked}>
          <legend>Preview a manual transfer</legend>
          <label><span>Source account</span><select name="realPairSource" value={sourceId} required onChange={event=>{setSourceId(event.target.value);setTargetId('');invalidate();}}>
            <option value="">Choose source</option>{activeAccounts.map(row=><option key={row.id} value={row.id}>{row.name} · {row.currencyCode}</option>)}</select></label>
          <label><span>Target account</span><select name="realPairTarget" value={targetId} required disabled={!source} onChange={event=>{setTargetId(event.target.value);invalidate();}}>
            <option value="">Choose target</option>{targets.map(row=><option key={row.id} value={row.id}>{row.name} · {row.currencyCode}</option>)}</select></label>
          <label><span>Positive source amount{source?' · '+source.currencyCode:''}</span><input name="realPairAmount" inputMode="decimal" maxLength={22} value={sourceAmount} required onChange={event=>{setSourceAmount(event.target.value);invalidate();}}/></label>
          <label><span>Manual rate{source&&target?' · '+target.currencyCode+' per '+source.currencyCode:''}</span><input name="realPairRate" inputMode="decimal" maxLength={22} value={rate} required onChange={event=>{setRate(event.target.value);invalidate();}}/></label>
          <button type="submit" className="button secondary" disabled={!source||!target||!sourceAmount||!rate}>Preview manual transfer</button>
        </fieldset>
      </form>
      {quote&&pairs&&<div className="field-stack" aria-label="Confirmed manual transfer quote">
        <strong>Debit {quote.sourceAmount} {quote.sourceCurrency} · Credit {quote.targetAmount} {quote.targetCurrency}</strong>
        <p>Manual rate {quote.rateTargetMajorPerSourceMajor} {quote.targetCurrency} per {quote.sourceCurrency}. {quote.rounded?'Rounded once to the target minor unit.':'Exact conversion.'}</p>
        <label><input name="realConfirmPair" type="checkbox" disabled={blocked} checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/> I confirm this exact target amount. Record it now.</label>
        <button type="button" className="button secondary" disabled={!confirmed||blocked} onClick={savePair}>Record foreign transfer</button>
      </div>}
    </section>
    <section className="panel field-stack" aria-label="Currency-aware ledger export">
      <div><h2>Export currency-aware ledger</h2><p>Version 3 JSON includes INR accounts, categories, transactions, separate foreign opening accounts, immutable transfer records and per-account projections.
        Exact minor amounts are strings. This is not a full application backup or import file.</p></div>
      <button type="button" className="button secondary" disabled={!data || !pairs || blocked} onClick={() => void exportJson()}>
        {downloading ? 'Preparing JSON…' : 'Download currency-aware JSON'}</button>
      {exportNotice && <p role="status">{exportNotice}</p>}{exportError && <p role="alert" className="error-message">{exportError}</p>}
      {data && data.length > 0 && <p>Personal CSV and XLSX cannot include foreign opening accounts or transfer records. Use the complete version 3 JSON instead.</p>}
      {!data && <p>Legacy CSV and XLSX are unavailable until the opening-account list is verified.</p>}
    </section>
  </>;
}
