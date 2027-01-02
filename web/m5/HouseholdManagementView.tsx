import { useEffect,useRef,useState } from 'react';
import type { FormEvent } from 'react';
import { z } from 'zod';

const id=z.uuid();
const commandShape=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('invite'),targetUserId:id,role:z.enum(['member','viewer']),expiresAt:z.iso.datetime({precision:3})}),
  z.strictObject({kind:z.literal('accept-invitation'),invitationId:id}),
  z.strictObject({kind:z.literal('revoke-invitation'),invitationId:id}),
  z.strictObject({kind:z.literal('grant-account-read'),membershipId:id,accountId:id}),
  z.strictObject({kind:z.literal('revoke-account-read'),membershipId:id,accountId:id}),
  z.strictObject({kind:z.literal('revoke-member'),membershipId:id}),
]);
type Command=z.infer<typeof commandShape>;
type Kind=Command['kind'];
const receiptShape=z.strictObject({kind:z.enum(['invite','accept-invitation','revoke-invitation','grant-account-read','revoke-account-read','revoke-member']),
  generationId:id,invitationId:id.optional(),membershipId:id.optional(),accountId:id.optional()});
const envelope=z.strictObject({syntheticOnly:z.literal(true),receipt:receiptShape});
type Receipt=z.infer<typeof receiptShape>;
type Attempt={key:string;command:Command};
type Send=(command:Command,key:string,signal:AbortSignal)=>Promise<{status:number;body:unknown}>;
const labels:Record<Kind,string>={'invite':'Create invitation metadata','accept-invitation':'Accept invitation metadata','revoke-invitation':'Revoke invitation',
  'grant-account-read':'Grant account read','revoke-account-read':'Revoke account read','revoke-member':'Revoke member'};
function matching(command:Command,receipt:Receipt){
  if(command.kind!==receipt.kind)return false;
  if(command.kind==='invite')return !!receipt.invitationId&&!receipt.accountId&&!receipt.membershipId;
  if(command.kind==='accept-invitation')return receipt.invitationId===command.invitationId&&receipt.membershipId===receipt.generationId&&!receipt.accountId;
  if(command.kind==='revoke-invitation')return receipt.invitationId===command.invitationId&&!receipt.membershipId&&!receipt.accountId;
  if(command.kind==='revoke-member')return receipt.membershipId===command.membershipId&&!receipt.invitationId&&!receipt.accountId;
  return receipt.membershipId===command.membershipId&&receipt.accountId===command.accountId&&!receipt.invitationId;
}
/** Dormant fixture view only. The server—not the UI—authorizes actor,
 * generation, household, policy and same-key replay. No real invitations,
 * contact addresses, notification delivery, finance or automatic authorization.
 * Unresolved requests retain the exact immutable key/body while mounted.
 * No credential or pending operation is persisted; reload recovery is future work. */
export function HouseholdManagementView({identityKey,role,send}:{identityKey:string;role:'owner'|'target';send:Send}){
  return <Content key={identityKey+':'+role} role={role} send={send}/>;
}
function Content({role,send}:{role:'owner'|'target';send:Send}){
  const [kind,setKind]=useState<Kind>(role==='owner'?'invite':'accept-invitation');
  const [first,setFirst]=useState(''),[second,setSecond]=useState(''),[expires,setExpires]=useState(''),[memberRole,setMemberRole]=useState<'member'|'viewer'>('member');
  const [review,setReview]=useState<Command|null>(null),[attempt,setAttempt]=useState<Attempt|null>(null);
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState(''),[receipt,setReceipt]=useState<Receipt|null>(null);
  const active=useRef<AbortController|null>(null);
  useEffect(()=>()=>{active.current?.abort();active.current=null;},[]);
  const submit=(event:FormEvent)=>{
    event.preventDefault();if(attempt||busy)return;
    setReceipt(null);setNotice('');
    const raw=kind==='invite'?{kind,targetUserId:first,role:memberRole,expiresAt:expires}
      :kind==='accept-invitation'||kind==='revoke-invitation'?{kind,invitationId:first}
      :kind==='revoke-member'?{kind,membershipId:first}:{kind,membershipId:first,accountId:second};
    const parsed=commandShape.safeParse(raw);
    if(!parsed.success){setReview(null);setNotice('Invalid synthetic command fields.');return;}
    setReview(parsed.data);
  };
  const execute=async(current:Attempt)=>{
    if(active.current)return;
    const controller=new AbortController();active.current=controller;setBusy(true);setNotice('');setReceipt(null);setAttempt(current);setReview(null);
    try{
      const result=await send(current.command,current.key,controller.signal);
      if(controller.signal.aborted||active.current!==controller)return;
      if([400,401,403,409,413].includes(result.status)){
        setAttempt(null);setNotice('Command denied; no new action confirmed.');return;
      }
      if(result.status!==200)throw new Error('unconfirmed');
      const parsed=envelope.parse(result.body);
      if(!matching(current.command,parsed.receipt))throw new Error('unconfirmed');
      setReceipt(parsed.receipt);setAttempt(null);setNotice('Synthetic command confirmed.');
      setFirst('');setSecond('');setExpires('');
    }catch{
      if(!controller.signal.aborted&&active.current===controller)setNotice('Outcome unconfirmed. Retry the same command.');
    }finally{
      if(active.current===controller){active.current=null;setBusy(false);}
    }
  };
  const confirm=()=>{if(review&&!attempt&&!busy)void execute({key:crypto.randomUUID(),command:review});};
  const locked=!!review||!!attempt||busy;
  const roleKinds:Kind[]=role==='owner'?['invite','grant-account-read','revoke-account-read','revoke-member','revoke-invitation']:['accept-invitation'];
  const firstLabel=kind==='invite'?'Target synthetic ID':kind==='accept-invitation'||kind==='revoke-invitation'?'Invitation ID':'Membership generation ID';
  return <section aria-label="Household management" style={{maxWidth:680,margin:'24px auto',padding:16,fontFamily:'system-ui, sans-serif',overflowWrap:'anywhere'}}>
    <h1>Household management</h1>
    <p>Fixture role: {role}. Synthetic metadata only. No real invitations, notifications or payments.</p>
    <form onSubmit={submit}>
      <fieldset disabled={locked}>
        <label>Operation <select name="operation" value={kind} onChange={e=>{setKind(e.target.value as Kind);setFirst('');setSecond('');setExpires('');setReceipt(null);setNotice('');}}>
          {roleKinds.map(k=><option key={k} value={k}>{labels[k]}</option>)}</select></label>
        <p><label>{firstLabel} <input name="first" value={first} onChange={e=>setFirst(e.target.value)} required/></label></p>
        {kind==='invite'&&<><p><label>Member role <select name="memberRole" value={memberRole} onChange={e=>setMemberRole(e.target.value as 'member'|'viewer')}><option value="member">Member</option><option value="viewer">Viewer</option></select></label></p>
          <p><label>Expiry (UTC ISO timestamp) <input name="expires" value={expires} onChange={e=>setExpires(e.target.value)} required/></label></p></>}
        {(kind==='grant-account-read'||kind==='revoke-account-read')&&<p><label>Account ID <input name="second" value={second} onChange={e=>setSecond(e.target.value)} required/></label></p>}
        <button type="submit">Review command</button>
      </fieldset>
    </form>
    {review&&<aside aria-label="Confirm synthetic command"><p>Confirm: {labels[review.kind]}</p><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{JSON.stringify(review,null,2)}</pre>
      <button type="button" data-testid="confirm-command" onClick={confirm}>Confirm command</button><button type="button" data-testid="cancel-command" onClick={()=>setReview(null)}>Cancel review</button></aside>}
    {busy&&<p role="status">Awaiting command result…</p>}
    {!!attempt&&!busy&&<button type="button" data-testid="retry-command" onClick={()=>void execute(attempt)}>Retry same command</button>}
    {!!notice&&<p role="status" data-testid="command-notice">{notice}</p>}
    {receipt&&<article aria-label="Command receipt"><h2>Confirmed receipt</h2><dl>
      <dt>Operation</dt><dd data-testid="receipt-kind">{receipt.kind}</dd>
      <dt>Generation</dt><dd data-testid="receipt-generation">{receipt.generationId}</dd>
      {receipt.invitationId&&<><dt>Invitation ID</dt><dd data-testid="receipt-invitation">{receipt.invitationId}</dd></>}
      {receipt.membershipId&&<><dt>Membership ID</dt><dd data-testid="receipt-membership">{receipt.membershipId}</dd></>}
      {receipt.accountId&&<><dt>Account ID</dt><dd data-testid="receipt-account">{receipt.accountId}</dd></>}
    </dl></article>}
  </section>;
}
