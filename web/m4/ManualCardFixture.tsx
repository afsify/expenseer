import { useLayoutEffect,useMemo,useRef,useState } from 'react';
import type { FormEvent } from 'react';
import { z } from 'zod';
import { MAX_PAISE,parseRupees,rupeeInput,validLedgerDate } from '../../shared/money.ts';
import { summarizeManualCardStatements } from '../../shared/m4/manual-card-statements.ts';
import { api,errorMessage,RequestFailure,useRequest } from '../api.ts';
import { Status } from '../widgets.tsx';
import { PersonalCsvDownload } from '../m2/PersonalCsvDownload.tsx';
import { PersonalXlsxDownload } from '../m3/PersonalXlsxDownload.tsx';

const path='/fixture/manual-card-statements',creditsPath='/fixture/manual-card-credits',fileName='expenseer-manual-card-statement-fixture-v1.json';
const id=z.uuid(),date=z.string().length(10).refine(v=>validLedgerDate(v+'T00:00:00Z'));
const minor=z.string().regex(/^(0|[1-9][0-9]{0,15})(?![\s\S])/).pipe(z.string().refine(v=>BigInt(v)<=MAX_PAISE));
const statement=z.strictObject({id,accountId:id,periodStart:date,periodEnd:date,dueDate:date,billedAmountPaise:minor,billedPrincipalPaise:minor.nullable(),minimumDueAtIssuePaise:minor.nullable()});
const credit=z.strictObject({id,accountId:id,statementId:id,creditedDate:date,amountCreditedPaise:minor});
const projectionRow=z.strictObject({id,periodStart:date,periodEnd:date,dueDate:date,billedAmountPaise:minor,billedPrincipalPaise:minor.nullable(),minimumDueAtIssuePaise:minor.nullable(),
  recordedCreditsPaise:minor,remainingRecordedStatementPaise:minor,recordedBilledAmountCovered:z.boolean(),creditCount:z.number().int().min(0).max(1000)});
const projection=z.strictObject({currency:z.literal('INR'),accountId:id,asOf:date,basis:z.literal('manual_billed_amount_and_recorded_credits'),
  actualCardBalanceAvailable:z.literal(false),lenderPayoffAvailable:z.literal(false),aggregateAcrossStatementsAvailable:z.literal(false),statements:z.array(projectionRow).max(120)});
const documentSchema=z.strictObject({format:z.literal('manual-card-statement-fixture-v1'),fixtureOnly:z.literal(true),completePersonalExport:z.literal(false),
  currencyCode:z.literal('INR'),minorDigits:z.literal(2),statements:z.array(statement).max(120),credits:z.array(credit).max(1000),projections:z.array(projection).max(120)});
const accountList=z.object({items:z.array(z.object({id,name:z.string(),kind:z.enum(['cash','savings','current','credit_card']),currency:z.literal('INR'),archivedAt:z.string().nullable()}))});
type Statement=z.infer<typeof statement>;type Credit=z.infer<typeof credit>;
type StatementBody={accountId:string;periodStart:string;periodEnd:string;dueDate:string;billedAmount:string;billedPrincipal:string|null;minimumDueAtIssue:string|null;confirm:true};
type CreditBody={accountId:string;statementId:string;creditedDate:string;amountCredited:string;confirm:true};
type Attempt=({kind:'statement';key:string;body:StatementBody;expected:Statement}|{kind:'credit';key:string;body:CreditBody;expected:Credit})&{uncertain:boolean};
const definitive=new Set(['invalid_input','invalid_json','origin_denied','csrf_denied','sign_in_required','workspace_required','not_found',
  'card_fixture_unavailable','card_statement_overlap','card_credit_exceeds_billed','debt_export_required','investment_export_required','currency_export_required','rate_limited']);
const money=(v:string)=>'₹'+rupeeInput(v);
function exactAmount(v:string){const n=parseRupees(v);if(v.startsWith('-')||n<0n)throw new RangeError();return n;}
function optionalAmount(v:string){return v===''?null:exactAmount(v);}
const validationScope={workspaceId:'00000000-0000-4000-8000-000000000001',userId:'00000000-0000-4000-8000-000000000002'};
/** Independent DTO arithmetic check, no cross-account aggregate or authentication claim. */
function verifiedDocument(value:unknown){
  const parsed=documentSchema.safeParse(value);if(!parsed.success)return undefined;
  const data=parsed.data,known=new Map(data.statements.map(s=>[s.id,s]));
  if(known.size!==data.statements.length||new Set(data.credits.map(c=>c.id)).size!==data.credits.length||data.credits.some(c=>known.get(c.statementId)?.accountId!==c.accountId))return undefined;
  try{
    const expected=[...new Set(data.statements.map(s=>s.accountId))].map(accountId=>{
      const rows=data.statements.filter(s=>s.accountId===accountId),applied=data.credits.filter(c=>c.accountId===accountId);
      const asOf=[...rows.map(s=>s.periodEnd),...applied.map(c=>c.creditedDate)].reduce((a,b)=>a>b?a:b);
      return summarizeManualCardStatements(validationScope,{account:{...validationScope,accountId,kind:'credit_card',currency:'INR'},asOf,
        statements:rows.map(s=>({...validationScope,id:s.id,accountId,periodStart:s.periodStart,periodEnd:s.periodEnd,dueDate:s.dueDate,
          billedAmount:rupeeInput(s.billedAmountPaise),billedPrincipal:s.billedPrincipalPaise===null?null:rupeeInput(s.billedPrincipalPaise),
          minimumDueAtIssue:s.minimumDueAtIssuePaise===null?null:rupeeInput(s.minimumDueAtIssuePaise)})),
        credits:applied.map(c=>({...validationScope,id:c.id,accountId,statementId:c.statementId,creditedDate:c.creditedDate,amountCredited:rupeeInput(c.amountCreditedPaise)}))});
    });
    return JSON.stringify(expected)===JSON.stringify(data.projections)?data:undefined;
  }catch{return undefined;}
}
function exactReceipt(original:Attempt,value:unknown){
  const result=(original.kind==='statement'?statement:credit).safeParse(value);
  return result.success&&JSON.stringify(result.data)===JSON.stringify(original.expected);
}
export function ManualCardFixture({csrf,visible,revision,legacyCsv,legacyXlsx}:{csrf:string;visible:boolean;revision:number;legacyCsv:boolean;legacyXlsx:boolean}){
  const request=useRequest<unknown>(path),data=useMemo(()=>verifiedDocument(request.data),[request.data]);
  const accounts=useRequest<unknown>('/accounts',revision),cards=useMemo(()=>{
    const result=accountList.safeParse(accounts.data);
    if(!result.success||new Set(result.data.items.map(a=>a.id)).size!==result.data.items.length)return undefined;
    return result.data.items.filter(a=>a.kind==='credit_card');
  },[accounts.data]);
  const names=useMemo(()=>new Map(cards?.map(c=>[c.id,c.name])??[]),[cards]);
  const [accountId,setAccountId]=useState(''),[periodStart,setPeriodStart]=useState(''),[periodEnd,setPeriodEnd]=useState(''),[dueDate,setDueDate]=useState('');
  const [billed,setBilled]=useState(''),[principal,setPrincipal]=useState(''),[minimum,setMinimum]=useState(''),[statementConfirm,setStatementConfirm]=useState(false);
  const [statementId,setStatementId]=useState(''),[creditedDate,setCreditedDate]=useState(''),[credited,setCredited]=useState(''),[creditConfirm,setCreditConfirm]=useState(false);
  const [pending,setPending]=useState<Attempt|null>(null),attempt=useRef<Attempt|null>(null),write=useRef<AbortController|null>(null),download=useRef<AbortController|null>(null);
  const [busy,setBusy]=useState(false),[downloading,setDownloading]=useState(false);
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[exportError,setExportError]=useState(''),[exportNotice,setExportNotice]=useState('');
  useLayoutEffect(()=>()=>{write.current?.abort();download.current?.abort();},[]);
  useLayoutEffect(()=>{if(!visible){download.current?.abort();download.current=null;setDownloading(false);setExportNotice('');}},[visible]);
  const blocked=busy||pending!==null||downloading;
  async function send(original:Attempt){
    if(write.current||attempt.current!==original)return;
    const task=new AbortController();write.current=task;setBusy(true);setError('');setNotice('');setExportNotice('');
    try{
      const response=await api<unknown>(original.kind==='statement'?path:creditsPath,{method:'POST',body:original.body,csrf,key:original.key,expectedStatus:201,signal:task.signal});
      if(task.signal.aborted)return;if(!exactReceipt(original,response))throw new Error('Unexpected manual card fixture receipt.');
      attempt.current=null;setPending(null);
      if(original.kind==='statement'){setPeriodStart('');setPeriodEnd('');setDueDate('');setBilled('');setPrincipal('');setMinimum('');setStatementConfirm(false);setStatementId(original.key);setNotice('Manual statement saved.');}
      else{setCredited('');setCreditConfirm(false);setNotice('Manual credited amount saved.');}
      request.retry();
    }catch(failure){
      if(task.signal.aborted)return;
      if(!original.uncertain&&failure instanceof RequestFailure&&failure.status>=400&&failure.status<500&&definitive.has(failure.code)){
        attempt.current=null;setPending(null);setError(errorMessage(failure));request.retry();accounts.retry();
      }else{original.uncertain=true;setError('Could not confirm this manual card record. Retry the same request before creating another. Reloading or leaving this workspace clears temporary retry state; check the records first.');}
    }finally{if(write.current===task){write.current=null;if(!task.signal.aborted)setBusy(false);}}
  }
  function start(original:Attempt){attempt.current=original;setPending(original);void send(original);}
  function submitStatement(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!data||!cards||attempt.current||!statementConfirm)return;
    if(!cards.some(c=>c.id===accountId&&!c.archivedAt)||![periodStart,periodEnd,dueDate].every(d=>date.safeParse(d).success)||periodEnd<periodStart||dueDate<periodEnd){
      setError('Choose an active INR card and valid statement and due dates.');return;
    }
    if(data.statements.some(s=>s.accountId===accountId&&s.periodStart<=periodEnd&&periodStart<=s.periodEnd)){
      setError('Statement period overlaps an existing statement.');return;
    }
    let b:bigint,p:bigint|null,m:bigint|null;
    try{b=exactAmount(billed);p=optionalAmount(principal);m=optionalAmount(minimum);}catch{setError('Enter non-negative exact INR amounts with up to two decimals.');return;}
    if((p!==null&&p>b)||(m!==null&&m>b)){setError('Historical principal and minimum cannot exceed the billed amount.');return;}
    const key=crypto.randomUUID(),body:StatementBody={accountId,periodStart,periodEnd,dueDate,billedAmount:billed,billedPrincipal:principal===''?null:principal,minimumDueAtIssue:minimum===''?null:minimum,confirm:true};
    start({kind:'statement',key,body,expected:{id:key,accountId,periodStart,periodEnd,dueDate,billedAmountPaise:b.toString(),billedPrincipalPaise:p?.toString()??null,minimumDueAtIssuePaise:m?.toString()??null},uncertain:false});
  }
  function submitCredit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!data||attempt.current||!creditConfirm)return;
    const chosen=data.statements.find(s=>s.id===statementId);
    if(!chosen||!date.safeParse(creditedDate).success||creditedDate<chosen.periodEnd){setError('Choose a statement and a credited date on or after its closing date.');return;}
    let n:bigint;try{n=exactAmount(credited);if(n===0n)throw new RangeError();}catch{setError('Enter a positive exact INR credited amount with up to two decimals.');return;}
    const existing=data.credits.filter(c=>c.statementId===statementId).reduce((a,c)=>a+BigInt(c.amountCreditedPaise),0n);
    if(existing+n>BigInt(chosen.billedAmountPaise)){setError('Recorded credits cannot exceed the billed amount.');return;}
    const key=crypto.randomUUID(),body:CreditBody={accountId:chosen.accountId,statementId,creditedDate,amountCredited:credited,confirm:true};
    start({kind:'credit',key,body,expected:{id:key,accountId:chosen.accountId,statementId,creditedDate,amountCreditedPaise:n.toString()},uncertain:false});
  }
  async function exportJson(){
    if(download.current||attempt.current||!visible||!data)return;
    const task=new AbortController();download.current=task;setDownloading(true);setExportNotice('');setExportError('');
    try{
      const response=await fetch('/api/v1/exports/manual-card-statement-fixture-v1.json',{headers:{Accept:'application/json'},credentials:'same-origin',cache:'no-store',redirect:'error',signal:task.signal});
      if(task.signal.aborted)return;if(response.status===401){window.dispatchEvent(new Event('expenseer-session-expired'));return;}
      if(response.status!==200||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')??'')||response.headers.get('content-disposition')!=='attachment; filename="'+fileName+'"')throw new Error('Manual card fixture export is unavailable.');
      const blob=await response.blob();if(!blob.size||blob.size>2*1024*1024||!verifiedDocument(JSON.parse(await blob.text())))throw new Error('Invalid manual card fixture export.');
      if(task.signal.aborted)return;
      const url=URL.createObjectURL(blob),link=document.createElement('a');
      try{link.href=url;link.download=fileName;document.body.append(link);link.click();}
      finally{link.remove();window.setTimeout(()=>URL.revokeObjectURL(url),1000);}
      setExportNotice('Manual card fixture JSON download started.');
    }catch(failure){if(!task.signal.aborted)setExportError(errorMessage(failure));}
    finally{if(download.current===task){download.current=null;if(!task.signal.aborted)setDownloading(false);}}
  }
  return <>
    <section className="panel field-stack" aria-label="Manual card statement fixture">
      <div><h2>Manual card statements</h2><p>Fictional rehearsal only. Record issuer-billed INR amounts and credits already applied to individual statements. No bank sync, payment initiation, lender payoff or ledger posting. Statement periods may carry balances; never add them together.</p></div>
      {!data?<Status error={request.error||(request.data?'Unexpected manual card fixture response.':undefined)} retry={request.retry}/>:<>
        {!data.statements.length&&<p>No manual card statements yet.</p>}
        {data.projections.map(p=><div className="field-stack" key={p.accountId}><strong>{names.get(p.accountId)??'Recorded card'} · latest record {p.asOf}</strong>
          {p.statements.map(s=><div className="field-stack" key={s.id}><strong>{s.periodStart} to {s.periodEnd}</strong>
            <span>Billed: {money(s.billedAmountPaise)} · Due date at issue: {s.dueDate}</span>
            <span>Historical billed principal: {s.billedPrincipalPaise===null?'Unknown':money(s.billedPrincipalPaise)}</span>
            <span>Historical minimum at issue: {s.minimumDueAtIssuePaise===null?'Unknown':money(s.minimumDueAtIssuePaise)}</span>
            <span>Recorded credits: {money(s.recordedCreditsPaise)}</span><span>Remaining recorded statement amount: {money(s.remainingRecordedStatementPaise)}</span>
          </div>)}</div>)}
        {data.credits.length>0&&<ul className="compact-list" aria-label="Manual card credit history">{data.credits.map(c=><li key={c.id}><span>{names.get(c.accountId)??'Recorded card'} · statement ending {data.statements.find(s=>s.id===c.statementId)?.periodEnd} · {c.creditedDate} · {money(c.amountCreditedPaise)}</span></li>)}</ul>}
        {!cards?<Status error={accounts.error||(accounts.data?'Unexpected card list.':undefined)} retry={accounts.retry}/>:<>
          {!cards.some(c=>!c.archivedAt)&&<p>Add an active INR credit card in Accounts to record a statement.</p>}
          <form className="field-stack" onSubmit={submitStatement}><fieldset className="field-stack" disabled={blocked||!cards.some(c=>!c.archivedAt)}><legend>Record manual statement</legend>
            <label><span>INR credit card</span><select name="cardAccount" required value={accountId} onChange={e=>{setAccountId(e.target.value);setStatementConfirm(false);}}><option value="">Choose card</option>{cards.filter(c=>!c.archivedAt).map(c=><option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
            <label><span>Period start</span><input name="cardPeriodStart" type="date" required value={periodStart} onChange={e=>{setPeriodStart(e.target.value);setStatementConfirm(false);}}/></label>
            <label><span>Period end</span><input name="cardPeriodEnd" type="date" required value={periodEnd} onChange={e=>{setPeriodEnd(e.target.value);setStatementConfirm(false);}}/></label>
            <label><span>Due date at issue</span><input name="cardDueDate" type="date" required value={dueDate} onChange={e=>{setDueDate(e.target.value);setStatementConfirm(false);}}/></label>
            <label><span>Billed amount (INR)</span><input name="cardBilled" inputMode="decimal" maxLength={17} value={billed} required onChange={e=>{setBilled(e.target.value);setStatementConfirm(false);}}/></label>
            <label><span>Historical billed principal (optional INR)</span><input name="cardPrincipal" inputMode="decimal" maxLength={17} value={principal} onChange={e=>{setPrincipal(e.target.value);setStatementConfirm(false);}}/></label>
            <label><span>Historical minimum at issue (optional INR)</span><input name="cardMinimum" inputMode="decimal" maxLength={17} value={minimum} onChange={e=>{setMinimum(e.target.value);setStatementConfirm(false);}}/></label>
            <label><input name="cardStatementConfirm" type="checkbox" checked={statementConfirm} onChange={e=>setStatementConfirm(e.target.checked)}/> Confirm this fictional manual statement record</label>
            <button type="submit" className="button secondary" disabled={!statementConfirm||!accountId||!periodStart||!periodEnd||!dueDate||!billed}>Save manual statement</button>
          </fieldset></form>
        </>}
        {data.statements.length>0&&<form className="field-stack" onSubmit={submitCredit}><fieldset className="field-stack" disabled={blocked}><legend>Record amount already credited</legend>
          <label><span>Statement</span><select name="cardCreditTarget" required value={statementId} onChange={e=>{setStatementId(e.target.value);setCreditConfirm(false);}}><option value="">Choose statement</option>{data.statements.map(s=><option key={s.id} value={s.id}>{names.get(s.accountId)??'Recorded card'} · {s.periodEnd}</option>)}</select></label>
          <label><span>Credited date</span><input name="cardCreditedDate" type="date" required value={creditedDate} onChange={e=>{setCreditedDate(e.target.value);setCreditConfirm(false);}}/></label>
          <label><span>Amount actually credited (INR)</span><input name="cardCredited" inputMode="decimal" required maxLength={17} value={credited} onChange={e=>{setCredited(e.target.value);setCreditConfirm(false);}}/></label>
          <label><input name="cardCreditConfirm" type="checkbox" checked={creditConfirm} onChange={e=>setCreditConfirm(e.target.checked)}/> Confirm this fictional credited record, not a payment</label>
          <button type="submit" className="button secondary" disabled={!creditConfirm||!statementId||!creditedDate||!credited}>Save manual credited amount</button>
        </fieldset></form>}
      </>}
      {pending&&<div className="field-stack"><p>Unconfirmed {pending.kind} request. Do not submit another record.</p><button type="button" className="button secondary" disabled={busy} onClick={()=>void send(pending)}>{busy?'Confirming…':'Retry same manual card request'}</button></div>}
      {notice&&<p role="status">{notice}</p>}{error&&<p role="alert" className="error-message">{error}</p>}
    </section>
    <section className="panel field-stack" aria-label="Manual card fixture export">
      <h2>Export manual card fixture</h2><p>Complete standalone card statement and recorded credit history only; not a complete personal ledger export or backup. Exact paise are strings.</p>
      <button type="button" className="button secondary" disabled={!data||blocked} onClick={()=>void exportJson()}>{downloading?'Preparing JSON…':'Download manual card JSON'}</button>
      {exportNotice&&<p role="status">{exportNotice}</p>}{exportError&&<p role="alert" className="error-message">{exportError}</p>}
      {data&&data.statements.length>0&&<p>Legacy personal CSV/XLSX cannot include these statements and are unavailable. A combined personal export is not yet supported.</p>}
      {!data&&<p>Legacy CSV/XLSX unavailable until fixture records are verified.</p>}
    </section>
    {visible&&data?.statements.length===0&&!blocked&&legacyCsv&&<PersonalCsvDownload/>}
    {visible&&data?.statements.length===0&&!blocked&&legacyXlsx&&<PersonalXlsxDownload/>}
  </>;
}
