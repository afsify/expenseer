import { useCallback,useEffect,useRef,useState } from 'react';
import { z } from 'zod';

const account=z.strictObject({accountId:z.uuid(),ledgerKind:z.literal('household')});
const scope=z.strictObject({syntheticOnly:z.literal(true),householdId:z.uuid(),role:z.enum(['owner','member','viewer'])});
const listShape=scope.extend({accounts:z.array(account).max(100)}).refine(v=>new Set(v.accounts.map(a=>a.accountId)).size===v.accounts.length);
const detailShape=scope.extend({account});
type View={kind:'loading'}|{kind:'unavailable'}|{kind:'list';data:z.infer<typeof listShape>}|{kind:'detail';data:z.infer<typeof detailShape>};
type Load=(accountId:string|null,signal:AbortSignal)=>Promise<unknown>;

/** Dormant, metadata-only read view; no production router/auth registration.
 * Parent must provide a fresh session identity and authorized transport.
 * Never persist a shared account payload or treat UI role as authorization.
 * A new scope key remounts the whole view before stale data can render. */
export function HouseholdReadView({identityKey,householdId,load}:{identityKey:string;householdId:string;load:Load}){
  return <HouseholdReadContent key={identityKey+':'+householdId} householdId={householdId} load={load}/>;
}
function HouseholdReadContent({householdId,load}:{householdId:string;load:Load}){
  const [view,setView]=useState<View>({kind:'loading'});
  const pending=useRef<AbortController|null>(null);
  const request=useCallback(async(accountId:string|null)=>{
    pending.current?.abort();
    const current=new AbortController();pending.current=current;
    setView({kind:'loading'});
    try{
      const raw=await load(accountId,current.signal);
      if(current.signal.aborted||pending.current!==current)return;
      if(accountId===null){
        const data=listShape.parse(raw);
        if(data.householdId!==householdId)throw new Error('scope');
        setView({kind:'list',data});
      }else{
        const data=detailShape.parse(raw);
        if(data.householdId!==householdId||data.account.accountId!==accountId)throw new Error('scope');
        setView({kind:'detail',data});
      }
    }catch{
      if(!current.signal.aborted&&pending.current===current)setView({kind:'unavailable'});
    }
  },[householdId,load]);
  useEffect(()=>{
    void request(null);
    const focus=()=>{void request(null);};
    window.addEventListener('focus',focus);
    return ()=>{pending.current?.abort();pending.current=null;window.removeEventListener('focus',focus);};
  },[request]);
  const role=view.kind==='list'||view.kind==='detail'?view.data.role:null;
  return <section aria-label="Shared accounts" style={{maxWidth:680,margin:'24px auto',padding:16,fontFamily:'system-ui, sans-serif',overflowWrap:'anywhere'}}>
    <h1>Shared accounts</h1>
    <p>Read only · Synthetic metadata preview. No balances, transactions or payments.</p>
    {role&&<p data-testid="household-role">Household role: {role}</p>}
    <button type="button" onClick={()=>void request(null)}>Refresh accounts</button>
    {view.kind==='loading'&&<p role="status">Checking access…</p>}
    {view.kind==='unavailable'&&<p role="alert">Shared account access unavailable. Refresh to check again.</p>}
    {view.kind==='list'&&(view.data.accounts.length===0?<p>No shared accounts accessible.</p>:
      <ul aria-label="Accessible household accounts">{view.data.accounts.map(a=><li key={a.accountId}>
        <button type="button" data-account-id={a.accountId} onClick={()=>void request(a.accountId)}>Account {a.accountId}</button>
      </li>)}</ul>)}
    {view.kind==='detail'&&<article aria-label="Shared account details">
      <h2>Account details</h2><dl><dt>Account ID</dt><dd>{view.data.account.accountId}</dd><dt>Ledger</dt><dd>Household</dd></dl>
      <button type="button" onClick={()=>void request(null)}>Back to accounts</button>
    </article>}
  </section>;
}
