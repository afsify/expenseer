import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { z } from 'zod';
import { MAX_PAISE, parseRupees, rupeeInput, validLedgerDate } from '../../shared/money.ts';
import { summarizeManualInvestments } from '../../shared/m4/manual-investments.ts';
import { api, errorMessage, RequestFailure, useRequest } from '../api.ts';
import { Status } from '../widgets.tsx';
import { PersonalCsvDownload } from '../m2/PersonalCsvDownload.tsx';
import { PersonalXlsxDownload } from '../m3/PersonalXlsxDownload.tsx';

const path='/fixture/manual-investments',valuesPath='/fixture/manual-investment-valuations';
const fileName='expenseer-manual-investment-fixture-v1.json';
const id=z.uuid(),date=z.string().length(10).refine(v=>validLedgerDate(v+'T00:00:00Z'));
const minor=z.string().regex(/^(0|[1-9][0-9]{0,15})(?![\s\S])/).pipe(z.string().refine(v=>BigInt(v)<=MAX_PAISE));
const signed=z.string().regex(/^(0|-?[1-9][0-9]{0,15})(?![\s\S])/).pipe(z.string().refine(v=>BigInt(v)>=-MAX_PAISE&&BigInt(v)<=MAX_PAISE));
const holding=z.strictObject({id,label:z.string().min(1).max(80),acquiredDate:date,historicalCostPaise:minor});
const valuation=z.strictObject({id,holdingId:id,date,recordedValuePaise:minor});
const holdingSnapshot=z.strictObject({holdingId:id,acquiredDate:date,historicalCostPaise:minor,
  latestValuationId:id.nullable(),latestValuationDate:date.nullable(),latestRecordedValuePaise:minor.nullable(),
  differenceFromHistoricalCostPaise:signed.nullable()});
const summary=z.strictObject({currency:z.literal('INR'),asOf:date,holdings:z.array(holdingSnapshot).max(100),
  holdingCount:z.number().int().min(0).max(100),valuedHoldingCount:z.number().int().min(0).max(100),missingValuationCount:z.number().int().min(0).max(100),
  completeForSuppliedHoldings:z.boolean(),totalHistoricalCostPaise:minor,totalRecordedValuePaise:minor.nullable(),differenceFromHistoricalCostPaise:signed.nullable()});
const documentSchema=z.strictObject({format:z.literal('manual-investment-fixture-v1'),fixtureOnly:z.literal(true),currencyCode:z.literal('INR'),minorDigits:z.literal(2),
  holdings:z.array(holding).max(100),valuations:z.array(valuation).max(1000),latestRecordedSnapshot:summary.nullable()});
type Holding=z.infer<typeof holding>;type Valuation=z.infer<typeof valuation>;type Summary=z.infer<typeof summary>;type Document=z.infer<typeof documentSchema>;
type HoldingBody={label:string;acquiredDate:string;historicalCost:string;confirm:true};
type ValueBody={holdingId:string;date:string;recordedValue:string;confirm:true};
type Attempt=({kind:'holding';key:string;body:HoldingBody;expected:Holding}|{kind:'valuation';key:string;body:ValueBody;expected:Valuation})&{uncertain:boolean};
const definitive=new Set(['invalid_input','invalid_json','origin_denied','csrf_denied','sign_in_required','workspace_required','not_found',
  'investment_fixture_unavailable','valuation_date_exists','debt_export_required','currency_export_required','rate_limited']);
const money=(v:string)=>'₹'+rupeeInput(v);
function exactAmount(v:string){const n=parseRupees(v);if(v.startsWith('-')||n<0n)throw new RangeError();return n;}
/** Local DTO arithmetic cross-check only, not authentication or access rights.
 * These fixed reference IDs are never transmitted or persisted. */
const validationScope={workspaceId:'00000000-0000-4000-8000-000000000001',userId:'00000000-0000-4000-8000-000000000002'};
function projection(data:Pick<Document,'holdings'|'valuations'>,asOf:string){
  return summarizeManualInvestments(validationScope,{asOf,holdings:data.holdings.filter(h=>h.acquiredDate<=asOf).map(h=>({...validationScope,id:h.id,
    acquiredDate:h.acquiredDate,historicalCost:rupeeInput(h.historicalCostPaise)})),
    valuations:data.valuations.filter(v=>v.date<=asOf).map(v=>({...validationScope,id:v.id,holdingId:v.holdingId,date:v.date,recordedValue:rupeeInput(v.recordedValuePaise)}))});
}
function verifiedDocument(value:unknown){
  const parsed=documentSchema.safeParse(value);if(!parsed.success)return undefined;
  const data=parsed.data,map=new Map(data.holdings.map(h=>[h.id,h]));
  if(map.size!==data.holdings.length||new Set(data.valuations.map(v=>v.id)).size!==data.valuations.length
    ||data.valuations.some(v=>!map.has(v.holdingId)||v.date<map.get(v.holdingId)!.acquiredDate))return undefined;
  const latest=[...data.holdings.map(h=>h.acquiredDate),...data.valuations.map(v=>v.date)].reduce<string|null>((a,b)=>a===null||b>a?b:a,null);
  try{
    const expected=latest===null?null:projection(data,latest);
    return JSON.stringify(expected)===JSON.stringify(data.latestRecordedSnapshot)?data:undefined;
  }catch{return undefined;}
}
function exactReceipt(original:Attempt,value:unknown){
  const result=(original.kind==='holding'?holding:valuation).safeParse(value);
  return result.success&&JSON.stringify(result.data)===JSON.stringify(original.expected);
}
function Snapshot({value,labels}:{value:Summary;labels:ReadonlyMap<string,string>}){
  return <div className="field-stack"><strong>Snapshot as of {value.asOf}</strong>
    <span>Recorded historical cost: {money(value.totalHistoricalCostPaise)}</span>
    <span>Recorded value total: {value.totalRecordedValuePaise===null?'Unavailable (missing '+value.missingValuationCount+' valuation(s))':money(value.totalRecordedValuePaise)}</span>
    <span>Difference from historical cost: {value.differenceFromHistoricalCostPaise===null?'Unavailable':money(value.differenceFromHistoricalCostPaise)}</span>
    <span>{value.valuedHoldingCount} of {value.holdingCount} supplied holdings valued</span>
    {value.holdings.map(h=><div key={h.holdingId} className="field-stack"><strong>{labels.get(h.holdingId)??'Manual holding'}</strong>
      <span>Historical cost: {money(h.historicalCostPaise)} · Acquired {h.acquiredDate}</span>
      <span>{h.latestRecordedValuePaise===null?'Latest recorded value: Unknown (no valuation)':'Latest recorded value: '+money(h.latestRecordedValuePaise)+' · Dated '+h.latestValuationDate}</span>
      <span>Difference from historical cost: {h.differenceFromHistoricalCostPaise===null?'Unknown':money(h.differenceFromHistoricalCostPaise)}</span>
    </div>)}
  </div>;
}
export function ManualInvestmentFixture({csrf,visible,legacyCsv,legacyXlsx}:{csrf:string;visible:boolean;legacyCsv:boolean;legacyXlsx:boolean}){
  const request=useRequest<unknown>(path),data=useMemo(()=>verifiedDocument(request.data),[request.data]);
  const labels=useMemo(()=>new Map(data?.holdings.map(h=>[h.id,h.label])??[]),[data]);
  const [label,setLabel]=useState(''),[acquiredDate,setAcquiredDate]=useState(''),[cost,setCost]=useState(''),[holdingConfirm,setHoldingConfirm]=useState(false);
  const [holdingId,setHoldingId]=useState(''),[valuationDate,setValuationDate]=useState(''),[value,setValue]=useState(''),[valuationConfirm,setValuationConfirm]=useState(false);
  const [asOf,setAsOf]=useState(''),[asOfResult,setAsOfResult]=useState<{data:Document;value:Summary}|null>(null);
  const [pending,setPending]=useState<Attempt|null>(null),attempt=useRef<Attempt|null>(null);
  const write=useRef<AbortController|null>(null),download=useRef<AbortController|null>(null),history=useRef<AbortController|null>(null);
  const [busy,setBusy]=useState(false),[downloading,setDownloading]=useState(false),[historyBusy,setHistoryBusy]=useState(false);
  const [error,setError]=useState(''),[notice,setNotice]=useState(''),[exportError,setExportError]=useState(''),[exportNotice,setExportNotice]=useState(''),[historyError,setHistoryError]=useState('');
  useLayoutEffect(()=>()=>{write.current?.abort();download.current?.abort();history.current?.abort();},[]);
  useLayoutEffect(()=>{if(!visible){
    download.current?.abort();download.current=null;setDownloading(false);setExportNotice('');
    history.current?.abort();history.current=null;setHistoryBusy(false);setAsOfResult(null);setHistoryError('');
  }},[visible]);
  const blocked=busy||pending!==null||downloading;
  function discardHistory(){history.current?.abort();history.current=null;setHistoryBusy(false);setAsOfResult(null);setHistoryError('');}
  async function send(original:Attempt){
    if(write.current||attempt.current!==original)return;
    const task=new AbortController();write.current=task;setBusy(true);setError('');setNotice('');setExportNotice('');
    try{
      const response=await api<unknown>(original.kind==='holding'?path:valuesPath,{method:'POST',body:original.body,csrf,key:original.key,expectedStatus:201,signal:task.signal});
      if(task.signal.aborted)return;if(!exactReceipt(original,response))throw new Error('Unexpected manual valuation fixture receipt.');
      attempt.current=null;setPending(null);
      if(original.kind==='holding'){setLabel('');setCost('');setAcquiredDate('');setHoldingConfirm(false);setHoldingId(original.key);setNotice('Manual holding saved.');}
      else{setValue('');setValuationConfirm(false);setNotice('Manual valuation saved.');}
      request.retry();
    }catch(failure){
      if(task.signal.aborted)return;
      if(!original.uncertain&&failure instanceof RequestFailure&&failure.status>=400&&failure.status<500&&definitive.has(failure.code)){
        attempt.current=null;setPending(null);setError(errorMessage(failure));request.retry();
      }else{original.uncertain=true;setError('Could not confirm this manual investment record. Retry the same request before creating another. Reloading or leaving this workspace clears temporary retry state; check the records first.');}
    }finally{if(write.current===task){write.current=null;if(!task.signal.aborted)setBusy(false);}}
  }
  function start(original:Attempt){discardHistory();attempt.current=original;setPending(original);void send(original);}
  function submitHolding(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!data||attempt.current||!holdingConfirm||!label.trim()||!date.safeParse(acquiredDate).success)return;
    let minor:bigint;try{minor=exactAmount(cost);}catch{setError('Enter non-negative exact INR historical cost with up to two decimals.');return;}
    const key=crypto.randomUUID(),body:HoldingBody={label:label.trim(),acquiredDate,historicalCost:cost,confirm:true};
    start({kind:'holding',key,body,expected:{id:key,label:body.label,acquiredDate,historicalCostPaise:minor.toString()},uncertain:false});
  }
  function submitValuation(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!data||attempt.current||!valuationConfirm||!date.safeParse(valuationDate).success)return;
    const selected=data.holdings.find(h=>h.id===holdingId);
    if(!selected||valuationDate<selected.acquiredDate){setError('Choose a holding and a date on or after acquisition.');return;}
    if(data.valuations.some(v=>v.holdingId===holdingId&&v.date===valuationDate)){setError('A manual valuation already exists for this holding and date.');return;}
    let minor:bigint;try{minor=exactAmount(value);}catch{setError('Enter a non-negative exact INR valuation with up to two decimals.');return;}
    const key=crypto.randomUUID(),body:ValueBody={holdingId,date:valuationDate,recordedValue:value,confirm:true};
    start({kind:'valuation',key,body,expected:{id:key,holdingId,date:valuationDate,recordedValuePaise:minor.toString()},uncertain:false});
  }
  async function viewAsOf(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(!data||blocked||!visible||history.current||!date.safeParse(asOf).success)return;
    const task=new AbortController();history.current=task;setHistoryBusy(true);setHistoryError('');setAsOfResult(null);
    try{
      const result=summary.safeParse(await api<unknown>(path+'/as-of?asOf='+encodeURIComponent(asOf),{signal:task.signal}));
      if(task.signal.aborted||history.current!==task)return;
      const expected=projection(data,asOf);
      if(!result.success||JSON.stringify(result.data)!==JSON.stringify(expected)){request.retry();throw new Error('Historical records changed or were incomplete. Refresh the holding list and try again.');}
      setAsOfResult({data,value:result.data});
    }catch(failure){if(!task.signal.aborted)setHistoryError(errorMessage(failure));}
    finally{if(history.current===task){history.current=null;if(!task.signal.aborted)setHistoryBusy(false);}}
  }
  async function exportJson(){
    if(download.current||attempt.current||!visible||!data)return;
    const task=new AbortController();download.current=task;setDownloading(true);setExportNotice('');setExportError('');
    try{
      const response=await fetch('/api/v1/exports/manual-investment-fixture-v1.json',{headers:{Accept:'application/json'},credentials:'same-origin',cache:'no-store',redirect:'error',signal:task.signal});
      if(task.signal.aborted)return;if(response.status===401){window.dispatchEvent(new Event('expenseer-session-expired'));return;}
      if(response.status!==200||!/^application\/json(?:;|$)/i.test(response.headers.get('content-type')??'')
        ||response.headers.get('content-disposition')!=='attachment; filename="'+fileName+'"')throw new Error('A complete manual investment fixture export is unavailable.');
      const blob=await response.blob();if(!blob.size||blob.size>2*1024*1024||!verifiedDocument(JSON.parse(await blob.text())))throw new Error('Invalid manual investment fixture export.');
      if(task.signal.aborted)return;
      const url=URL.createObjectURL(blob),link=document.createElement('a');
      try{link.href=url;link.download=fileName;document.body.append(link);link.click();}
      finally{link.remove();window.setTimeout(()=>URL.revokeObjectURL(url),1000);}
      setExportNotice('Manual investment fixture JSON download started.');
    }catch(failure){if(!task.signal.aborted)setExportError(errorMessage(failure));}
    finally{if(download.current===task){download.current=null;if(!task.signal.aborted)setDownloading(false);}}
  }
  return <>
    <section className="panel field-stack" aria-label="Manual investment fixture">
      <div><h2>Manual investment snapshot</h2><p>Fictional rehearsal only. User-entered historical cost and dated manual INR valuations, not live market prices, returns, tax basis, net worth, trading or advice. No ledger posting.</p></div>
      {!data?<Status error={request.error||(request.data?'Unexpected manual investment fixture response.':undefined)} retry={request.retry}/>:<>
        {data.latestRecordedSnapshot?<Snapshot value={data.latestRecordedSnapshot} labels={labels}/>:<p>No manual holdings yet.</p>}
        {data.valuations.length>0&&<ul className="compact-list" aria-label="Manual valuation history">{data.valuations.map(v=><li key={v.id}><span>{labels.get(v.holdingId)} · {v.date} · {money(v.recordedValuePaise)}</span></li>)}</ul>}
        <form className="field-stack" onSubmit={submitHolding}><fieldset className="field-stack" disabled={blocked}><legend>Record manual holding</legend>
          <label><span>Holding label</span><input name="investmentLabel" value={label} maxLength={80} required onChange={e=>{setLabel(e.target.value);setHoldingConfirm(false);}}/></label>
          <label><span>Acquisition date</span><input name="investmentAcquiredDate" type="date" required value={acquiredDate} onChange={e=>{setAcquiredDate(e.target.value);setHoldingConfirm(false);}}/></label>
          <label><span>Historical cost (INR)</span><input name="investmentHistoricalCost" inputMode="decimal" maxLength={17} value={cost} required onChange={e=>{setCost(e.target.value);setHoldingConfirm(false);}}/></label>
          <label><input name="investmentHoldingConfirm" type="checkbox" checked={holdingConfirm} onChange={e=>setHoldingConfirm(e.target.checked)}/> Confirm this fictional manual holding record</label>
          <button type="submit" className="button secondary" disabled={!holdingConfirm||!label.trim()||!acquiredDate||!cost}>Save manual holding</button>
        </fieldset></form>
        {data.holdings.length>0&&<form className="field-stack" onSubmit={submitValuation}><fieldset className="field-stack" disabled={blocked}><legend>Record dated manual valuation</legend>
          <label><span>Holding</span><select name="investmentValuationTarget" required value={holdingId} onChange={e=>{setHoldingId(e.target.value);setValuationConfirm(false);}}><option value="">Choose holding</option>{data.holdings.map(h=><option key={h.id} value={h.id}>{h.label}</option>)}</select></label>
          <label><span>Valuation date</span><input name="investmentValuationDate" type="date" required value={valuationDate} onChange={e=>{setValuationDate(e.target.value);setValuationConfirm(false);}}/></label>
          <label><span>Recorded value (INR, zero is valid)</span><input name="investmentRecordedValue" inputMode="decimal" required maxLength={17} value={value} onChange={e=>{setValue(e.target.value);setValuationConfirm(false);}}/></label>
          <label><input name="investmentValueConfirm" type="checkbox" checked={valuationConfirm} onChange={e=>setValuationConfirm(e.target.checked)}/> Confirm this fictional manual valuation record</label>
          <button type="submit" className="button secondary" disabled={!valuationConfirm||!holdingId||!valuationDate||!value}>Save manual valuation</button>
        </fieldset></form>}
      </>}
      {pending&&<div className="field-stack"><p>Unconfirmed {pending.kind} request. Do not submit another record.</p><button type="button" className="button secondary" disabled={busy} onClick={()=>void send(pending)}>{busy?'Confirming…':'Retry same manual investment request'}</button></div>}
      {notice&&<p role="status">{notice}</p>}{error&&<p role="alert" className="error-message">{error}</p>}
    </section>
    <section className="panel field-stack" aria-label="Manual investment historical snapshot">
      <h2>View a historical snapshot</h2><p>Includes only holdings acquired on or before the selected date and their latest manual valuation by that date. Missing is not zero.</p>
      <form className="field-stack" onSubmit={viewAsOf}><fieldset className="field-stack" disabled={!data||blocked||historyBusy}>
        <label><span>As-of date</span><input name="investmentAsOf" type="date" value={asOf} required onChange={e=>{discardHistory();setAsOf(e.target.value);}}/></label>
        <button type="submit" className="button secondary" disabled={!asOf}>{historyBusy?'Loading snapshot…':'View as-of snapshot'}</button>
      </fieldset></form>
      {asOfResult&&asOfResult.data===data&&<Snapshot value={asOfResult.value} labels={labels}/>}
      {historyError&&<p role="alert" className="error-message">{historyError}</p>}
    </section>
    <section className="panel field-stack" aria-label="Manual investment fixture export">
      <h2>Export manual investment fixture</h2><p>Complete standalone holding and valuation history only, not complete personal ledger export or backup. Exact paise values are strings.</p>
      <button type="button" className="button secondary" disabled={!data||blocked} onClick={()=>void exportJson()}>{downloading?'Preparing JSON…':'Download manual investment JSON'}</button>
      {exportNotice&&<p role="status">{exportNotice}</p>}{exportError&&<p role="alert" className="error-message">{exportError}</p>}
      {data&&data.holdings.length>0&&<p>Legacy personal CSV/XLSX cannot include these holdings and are unavailable. A combined personal export is not yet supported.</p>}
      {!data&&<p>Legacy CSV/XLSX unavailable until fixture records are verified.</p>}
    </section>
    {visible&&data?.holdings.length===0&&!blocked&&legacyCsv&&<PersonalCsvDownload/>}
    {visible&&data?.holdings.length===0&&!blocked&&legacyXlsx&&<PersonalXlsxDownload/>}
  </>;
}
