import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { z } from 'zod';
import { MAX_PAISE, parseRupees, rupeeInput, validLedgerDate } from '../../shared/money.ts';
import { summarizeManualDebt } from '../../shared/m4/manual-debt.ts';
import { api, errorMessage, RequestFailure, useRequest } from '../api.ts';
import { Status } from '../widgets.tsx';
import { PersonalCsvDownload } from '../m2/PersonalCsvDownload.tsx';
import { PersonalXlsxDownload } from '../m3/PersonalXlsxDownload.tsx';

const path='/fixture/manual-debts', repayPath='/fixture/manual-debt-repayments';
const fileName='expenseer-manual-debt-fixture-v1.json';
const id=z.uuid();
const date=z.string().length(10).refine(v=>validLedgerDate(v+'T00:00:00Z'));
const minor=z.string().regex(/^(0|[1-9][0-9]{0,15})(?![\s\S])/).pipe(z.string().refine(v=>BigInt(v)<=MAX_PAISE));
const debt=z.strictObject({id,label:z.string().min(1).max(80),openingDate:date,openingPrincipalPaise:minor});
const payment=z.strictObject({id,debtId:id,date,principalPaise:minor,interestAndFeesPaise:minor});
const projection=z.strictObject({currency:z.literal('INR'),debtId:id,asOf:date,openingPrincipalPaise:minor,
  principalPaidPaise:minor,interestAndFeesPaidPaise:minor,totalRecordedPaidPaise:minor,remainingPrincipalPaise:minor,
  principalSettled:z.boolean(),repaymentCount:z.number().int().min(0).max(1000)});
const documentSchema=z.strictObject({format:z.literal('manual-debt-fixture-v1'),fixtureOnly:z.literal(true),
  currencyCode:z.literal('INR'),minorDigits:z.literal(2),debts:z.array(debt).max(100),repayments:z.array(payment).max(1000),
  projections:z.array(projection).max(100)});
type Debt=z.infer<typeof debt>;type Payment=z.infer<typeof payment>;
type OpenBody={label:string;openingDate:string;openingPrincipal:string;confirm:true};
type PaymentBody={debtId:string;date:string;principal:string;interestAndFees:string;confirm:true};
type Attempt=({kind:'opening';key:string;body:OpenBody;expected:Debt}|{kind:'repayment';key:string;body:PaymentBody;expected:Payment}) & {uncertain:boolean};
const definitive=new Set(['invalid_input','invalid_json','origin_denied','csrf_denied','sign_in_required','workspace_required','not_found','debt_fixture_unavailable','rate_limited']);
const money=(v:string)=>'₹'+rupeeInput(v);
function exactAmount(value:string){
  const amount=parseRupees(value);
  if(value.startsWith('-')||amount<0n)throw new RangeError();
  return amount;
}
/** This local check verifies only complete DTO arithmetic, never identity.
 * Fixed validation IDs are not sent or persisted; server owns authorization. */
const validationScope={workspaceId:'00000000-0000-4000-8000-000000000001',userId:'00000000-0000-4000-8000-000000000002'};
function verifiedDocument(value:unknown){
  const parsed=documentSchema.safeParse(value);
  if(!parsed.success)return undefined;
  const data=parsed.data;
  if(new Set(data.debts.map(d=>d.id)).size!==data.debts.length||new Set(data.repayments.map(r=>r.id)).size!==data.repayments.length
    ||new Set(data.projections.map(r=>r.debtId)).size!==data.projections.length||data.projections.length!==data.debts.length
    ||data.repayments.some(r=>!data.debts.some(d=>d.id===r.debtId)))return undefined;
  try{
    for(const d of data.debts){
      const rows=data.repayments.filter(r=>r.debtId===d.id),asOf=rows.reduce((a,r)=>a>r.date?a:r.date,d.openingDate);
      const expected=summarizeManualDebt(validationScope,{asOf,debt:{...validationScope,id:d.id,openingDate:d.openingDate,
        openingPrincipal:rupeeInput(d.openingPrincipalPaise)},repayments:rows.map(r=>({...validationScope,id:r.id,debtId:r.debtId,date:r.date,
        principal:rupeeInput(r.principalPaise),interestAndFees:rupeeInput(r.interestAndFeesPaise)}))});
      const actual=data.projections.find(r=>r.debtId===d.id);
      if(!actual||JSON.stringify(actual)!==JSON.stringify(expected))return undefined;
    }
    return data;
  }catch{return undefined;}
}
function exactReceipt(original:Attempt,value:unknown){
  const result=(original.kind==='opening'?debt:payment).safeParse(value);
  return result.success&&JSON.stringify(result.data)===JSON.stringify(original.expected);
}
export function ManualDebtFixture({csrf,visible,legacyCsv,legacyXlsx}:{csrf:string;visible:boolean;legacyCsv:boolean;legacyXlsx:boolean}){
  const request=useRequest<unknown>(path),data=useMemo(()=>verifiedDocument(request.data),[request.data]);
  const [label,setLabel]=useState(''),[openingDate,setOpeningDate]=useState(''),[opening,setOpening]=useState('');
  const [openingConfirm,setOpeningConfirm]=useState(false);
  const [debtId,setDebtId]=useState(''),[repaymentDate,setRepaymentDate]=useState(''),[principal,setPrincipal]=useState(''),[cost,setCost]=useState('0.00');
  const [repaymentConfirm,setRepaymentConfirm]=useState(false);
  const [pending,setPending]=useState<Attempt|null>(null),attempt=useRef<Attempt|null>(null);
  const write=useRef<AbortController|null>(null),download=useRef<AbortController|null>(null);
  const [busy,setBusy]=useState(false),[downloading,setDownloading]=useState(false);
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[exportError,setExportError]=useState(''),[exportNotice,setExportNotice]=useState('');
  useLayoutEffect(()=>()=>{write.current?.abort();download.current?.abort();},[]);
  useLayoutEffect(()=>{if(!visible){download.current?.abort();download.current=null;setDownloading(false);setExportNotice('');}},[visible]);
  const blocked=busy||pending!==null||downloading;
  async function send(original:Attempt){
    if(write.current||attempt.current!==original)return;
    const task=new AbortController();write.current=task;setBusy(true);setError('');setNotice('');setExportNotice('');
    try{
      const receipt=await api<unknown>(original.kind==='opening'?path:repayPath,{method:'POST',body:original.body,csrf,key:original.key,expectedStatus:201,signal:task.signal});
      if(task.signal.aborted)return;
      if(!exactReceipt(original,receipt))throw new Error('Unexpected manual debt fixture receipt.');
      attempt.current=null;setPending(null);
      if(original.kind==='opening'){setLabel('');setOpening('');setOpeningDate('');setOpeningConfirm(false);setDebtId(original.key);setNotice('Manual debt opening saved.');}
      else{setPrincipal('');setCost('0.00');setRepaymentConfirm(false);setNotice('Manual repayment record saved.');}
      request.retry();
    }catch(failure){
      if(task.signal.aborted)return;
      if(!original.uncertain&&failure instanceof RequestFailure&&failure.status>=400&&failure.status<500&&definitive.has(failure.code)){
        attempt.current=null;setPending(null);setError(errorMessage(failure));request.retry();
      }else{
        original.uncertain=true;setError('Could not confirm this manual debt record. Retry the same request before creating another. Reloading or leaving this workspace clears the temporary retry state; check the records first.');
      }
    }finally{if(write.current===task){write.current=null;if(!task.signal.aborted)setBusy(false);}}
  }
  function start(original:Attempt){attempt.current=original;setPending(original);void send(original);}
  function submitOpening(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!data||attempt.current||!openingConfirm||!label.trim()||!date.safeParse(openingDate).success)return;
    let minor:bigint;
    try{minor=exactAmount(opening);if(minor===0n)throw new RangeError();}
    catch{setError('Enter a positive exact INR opening principal with up to two decimals.');return;}
    const key=crypto.randomUUID(),body:OpenBody={label:label.trim(),openingDate,openingPrincipal:opening,confirm:true};
    start({kind:'opening',key,body,expected:{id:key,label:body.label,openingDate,openingPrincipalPaise:minor.toString()},uncertain:false});
  }
  function submitRepayment(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!data||attempt.current||!repaymentConfirm||!date.safeParse(repaymentDate).success)return;
    const selected=data.debts.find(d=>d.id===debtId),balance=data.projections.find(r=>r.debtId===debtId);
    if(!selected||!balance||repaymentDate<selected.openingDate){setError('Choose a debt and a date on or after opening.');return;}
    let paid:bigint,fees:bigint;
    try{paid=exactAmount(principal);fees=exactAmount(cost);
      if(paid+fees===0n||paid+fees>MAX_PAISE||paid>BigInt(balance.remainingPrincipalPaise))throw new RangeError();}
    catch{setError('Enter exact non-negative INR amounts; total must be positive and principal cannot exceed remaining principal.');return;}
    const key=crypto.randomUUID(),body:PaymentBody={debtId,date:repaymentDate,principal,interestAndFees:cost,confirm:true};
    start({kind:'repayment',key,body,expected:{id:key,debtId,date:repaymentDate,principalPaise:paid.toString(),interestAndFeesPaise:fees.toString()},uncertain:false});
  }
  async function exportJson(){
    if(download.current||attempt.current||!visible||!data)return;
    const task=new AbortController();download.current=task;setDownloading(true);setExportNotice('');setExportError('');
    try{
      const response=await fetch('/api/v1/exports/manual-debt-fixture-v1.json',{headers:{Accept:'application/json'},credentials:'same-origin',cache:'no-store',redirect:'error',signal:task.signal});
      if(task.signal.aborted)return;
      if(response.status===401){window.dispatchEvent(new Event('expenseer-session-expired'));return;}
      if(response.status!==200||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')??'')
        ||response.headers.get('content-disposition')!=='attachment; filename="'+fileName+'"')throw new Error('A complete manual debt fixture export is unavailable.');
      const blob=await response.blob();
      if(!blob.size||blob.size>2*1024*1024||!verifiedDocument(JSON.parse(await blob.text())))throw new Error('Invalid manual debt fixture export.');
      if(task.signal.aborted)return;
      const url=URL.createObjectURL(blob),link=document.createElement('a');
      try{link.href=url;link.download=fileName;document.body.append(link);link.click();}
      finally{link.remove();window.setTimeout(()=>URL.revokeObjectURL(url),1000);}
      setExportNotice('Manual debt fixture JSON download started.');
    }catch(failure){if(!task.signal.aborted)setExportError(errorMessage(failure));}
    finally{if(download.current===task){download.current=null;if(!task.signal.aborted)setDownloading(false);}}
  }
  return <>
    <section className="panel field-stack" aria-label="Manual debt fixture">
      <div><h2>Manual debt records</h2><p>Fictional rehearsal only. Record INR principal and manually allocated repayment costs. No lender payoff quote, bank payment, automatic interest or ledger posting.</p></div>
      {!data?<Status error={request.error||(request.data?'Unexpected manual debt fixture response.':undefined)} retry={request.retry}/>:<>
        {!data.debts.length?<p>No manual debt records yet.</p>:<ul className="compact-list">{data.debts.map(d=>{
          const summary=data.projections.find(r=>r.debtId===d.id)!;
          return <li key={d.id} className="field-stack"><strong>{d.label}</strong><span>Opened {d.openingDate} · Opening principal: {money(d.openingPrincipalPaise)}</span>
            <span>Principal repaid: {money(summary.principalPaidPaise)} · Interest and fees recorded: {money(summary.interestAndFeesPaidPaise)}</span>
            <span>Remaining principal: {money(summary.remainingPrincipalPaise)} · Recorded total: {money(summary.totalRecordedPaidPaise)}</span>
            <span>{summary.principalSettled?'Principal settled (not lender payoff confirmation)':'Principal outstanding'} · As of {summary.asOf}</span>
            {data.repayments.filter(r=>r.debtId===d.id).map(r=><span key={r.id} className="muted">{r.date} · Principal {money(r.principalPaise)} · Costs {money(r.interestAndFeesPaise)}</span>)}</li>;
        })}</ul>}
        <form className="field-stack" onSubmit={submitOpening}><fieldset className="field-stack" disabled={blocked}><legend>Open manual debt record</legend>
          <label><span>Debt label</span><input name="debtLabel" value={label} maxLength={80} required onChange={e=>{setLabel(e.target.value);setOpeningConfirm(false);}}/></label>
          <label><span>Opening date</span><input name="debtOpeningDate" type="date" required value={openingDate} onChange={e=>{setOpeningDate(e.target.value);setOpeningConfirm(false);}}/></label>
          <label><span>Opening principal (INR)</span><input name="debtOpeningPrincipal" inputMode="decimal" maxLength={17} required value={opening} onChange={e=>{setOpening(e.target.value);setOpeningConfirm(false);}}/></label>
          <label><input name="debtOpeningConfirm" type="checkbox" checked={openingConfirm} onChange={e=>setOpeningConfirm(e.target.checked)}/> Confirm this fictional manual opening record</label>
          <button type="submit" className="button secondary" disabled={!openingConfirm||!label.trim()||!openingDate||!opening}>Save manual debt opening</button>
        </fieldset></form>
        {data.debts.length>0&&<form className="field-stack" onSubmit={submitRepayment}><fieldset className="field-stack" disabled={blocked}><legend>Record manual repayment</legend>
          <label><span>Debt</span><select name="debtRepaymentTarget" required value={debtId} onChange={e=>{setDebtId(e.target.value);setRepaymentConfirm(false);}}><option value="">Choose debt</option>{data.debts.map(d=><option key={d.id} value={d.id}>{d.label}</option>)}</select></label>
          <label><span>Repayment date</span><input name="debtRepaymentDate" type="date" required value={repaymentDate} onChange={e=>{setRepaymentDate(e.target.value);setRepaymentConfirm(false);}}/></label>
          <label><span>Principal repaid (INR)</span><input name="debtPrincipalPaid" inputMode="decimal" required maxLength={17} value={principal} onChange={e=>{setPrincipal(e.target.value);setRepaymentConfirm(false);}}/></label>
          <label><span>Interest and fees paid (INR)</span><input name="debtCostsPaid" inputMode="decimal" required maxLength={17} value={cost} onChange={e=>{setCost(e.target.value);setRepaymentConfirm(false);}}/></label>
          <label><input name="debtRepaymentConfirm" type="checkbox" checked={repaymentConfirm} onChange={e=>setRepaymentConfirm(e.target.checked)}/> Confirm this fictional manual repayment record</label>
          <button type="submit" className="button secondary" disabled={!repaymentConfirm||!debtId||!repaymentDate||!principal||!cost}>Save manual repayment</button>
        </fieldset></form>}
      </>}
      {pending&&<div className="field-stack"><p>Unconfirmed {pending.kind} request. Do not submit another record.</p><button type="button" className="button secondary" disabled={busy} onClick={()=>void send(pending)}>{busy?'Confirming…':'Retry same manual debt request'}</button></div>}
      {notice&&<p role="status">{notice}</p>}{error&&<p role="alert" className="error-message">{error}</p>}
    </section>
    <section className="panel field-stack" aria-label="Manual debt fixture export">
      <h2>Export manual debt fixture</h2><p>Complete debt fixture JSON only, not a complete personal ledger export or backup. Exact paise values are strings.</p>
      <button type="button" className="button secondary" disabled={!data||blocked} onClick={()=>void exportJson()}>{downloading?'Preparing JSON…':'Download manual debt JSON'}</button>
      {exportNotice&&<p role="status">{exportNotice}</p>}{exportError&&<p role="alert" className="error-message">{exportError}</p>}
      {data&&data.debts.length>0&&<p>Legacy personal CSV/XLSX cannot include these debt records and are unavailable. A combined personal export is not yet supported.</p>}
      {!data&&<p>Legacy CSV/XLSX unavailable until the fixture records are verified.</p>}
    </section>
    {visible&&data?.debts.length===0&&!blocked&&legacyCsv&&<PersonalCsvDownload/>}
    {visible&&data?.debts.length===0&&!blocked&&legacyXlsx&&<PersonalXlsxDownload/>}
  </>;
}
