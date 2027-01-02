import { z } from 'zod';

/** A disposable pure M5 policy rehearsal. The existing personal workspace
 * authentication, memberships, ledger and export contracts are untouched.
 * These supplied synthetic fixtures are NOT trusted runtime authorization.
 * A later authenticated, server-owned, transactionally checked implementation
 * must isolate household storage, verify identity, and enforce fresh grants.
 * No invitation delivery, real ledger writes, or financial settlement exists. */
const id=z.uuid().transform(v=>v.toLowerCase());
const instant=z.iso.datetime({precision:3}).refine(v=>Number.isFinite(Date.parse(v)));
const scope=z.strictObject({householdId:id});
const membership=scope.extend({membershipId:id,userId:id,role:z.enum(['owner','member','viewer']),status:z.enum(['active','revoked'])});
const account=scope.extend({accountId:id,ledgerKind:z.literal('household')});
const grant=scope.extend({accountId:id,membershipId:id,permission:z.literal('read'),status:z.enum(['active','revoked'])});
const invitation=scope.extend({invitationId:id,createdByMembershipId:id,targetUserId:id,role:z.enum(['member','viewer']),
  status:z.enum(['pending','accepted','revoked']),createdAt:instant,expiresAt:instant});
const snapshot=scope.extend({syntheticOnly:z.literal(true),asOf:instant,privateWorkspaceIds:z.array(id).max(100),
  memberships:z.array(membership).min(1).max(100),accounts:z.array(account).max(100),grants:z.array(grant).max(1000),invitations:z.array(invitation).max(100)});
const session=scope.extend({syntheticOnly:z.literal(true),verified:z.literal(true),userId:id});
const action=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('read-account'),accountId:id}),
  z.strictObject({kind:z.literal('invite'),targetUserId:id,role:z.enum(['member','viewer'])}),
  z.strictObject({kind:z.literal('accept-invitation'),invitationId:id}),
  z.strictObject({kind:z.literal('revoke-invitation'),invitationId:id}),
  z.strictObject({kind:z.literal('grant-account-read'),membershipId:id,accountId:id}),
  z.strictObject({kind:z.literal('revoke-account-read'),membershipId:id,accountId:id}),
  z.strictObject({kind:z.literal('revoke-member'),membershipId:id}),
  // Explicitly unsupported at this stage, even for an owner.
  z.strictObject({kind:z.literal('record-shared-expense'),accountId:id}),
  z.strictObject({kind:z.literal('record-settlement')}),
]);
const distinct=(values:readonly string[])=>new Set(values).size===values.length;
const invalid=():never=>{throw new RangeError('Synthetic household policy snapshot unavailable.');};
type Invitation=z.infer<typeof invitation>;
type Membership=z.infer<typeof membership>;

/** Deny-by-default decisions, no financial or personal record is returned.
 * Each invocation uses a supplied fresh synthetic snapshot, no cached grant.
 * Revoked membership IDs are immutable generations: a later rejoin must create
 * a new membership ID and obtain new grants, not reactivate an old generation.
 * Invitation acceptance here is only a policy decision, not a state transition. */
export function qualifyHouseholdAccess(rawSnapshot:unknown,rawSession:unknown,rawAction:unknown):boolean{
  const state=snapshot.parse(rawSnapshot),actor=session.parse(rawSession),request=action.parse(rawAction);
  if(!distinct(state.privateWorkspaceIds)||state.privateWorkspaceIds.includes(state.householdId))invalid();
  const rows=[...state.memberships,...state.accounts,...state.grants,...state.invitations];
  if(rows.some(row=>row.householdId!==state.householdId))invalid();
  if(!distinct(state.memberships.map(m=>m.membershipId))||!distinct(state.accounts.map(a=>a.accountId))
    ||!distinct(state.grants.map(g=>g.membershipId+':'+g.accountId))||!distinct(state.invitations.map(i=>i.invitationId)))invalid();
  const owners=state.memberships.filter(m=>m.role==='owner');
  // First slice deliberately does not support owner transfer or multiple owners.
  if(owners.length!==1||owners[0].status!=='active')invalid();
  const owner=owners[0],members=new Map(state.memberships.map(m=>[m.membershipId,m]));
  const active=new Map<string,Membership>();
  for(const m of state.memberships){
    if(m.status==='active'){if(active.has(m.userId))invalid();active.set(m.userId,m);}
  }
  const accounts=new Set(state.accounts.map(a=>a.accountId));
  const grants=new Map(state.grants.map(g=>[g.membershipId+':'+g.accountId,g]));
  for(const g of state.grants)if(!members.has(g.membershipId)||members.get(g.membershipId)?.role==='owner'||!accounts.has(g.accountId))invalid();
  const pending=(i:Invitation)=>i.status==='pending'&&i.createdAt<=state.asOf&&state.asOf<i.expiresAt;
  const pendingTargets=new Set<string>();
  for(const i of state.invitations){
    if(i.createdByMembershipId!==owner.membershipId||i.targetUserId===owner.userId||i.createdAt>state.asOf||i.expiresAt<=i.createdAt)invalid();
    if(i.status==='accepted'&&!state.memberships.some(m=>m.userId===i.targetUserId&&m.role===i.role))invalid();
    if(pending(i)){
      if(active.has(i.targetUserId)||pendingTargets.has(i.targetUserId))invalid();
      pendingTargets.add(i.targetUserId);
    }
  }
  if(actor.householdId!==state.householdId)return false;
  const membership=active.get(actor.userId),isOwner=membership?.membershipId===owner.membershipId;
  switch(request.kind){
    case 'read-account':
      return accounts.has(request.accountId)&&!!membership&&(isOwner||grants.get(membership.membershipId+':'+request.accountId)?.status==='active');
    case 'invite':
      return isOwner&&request.targetUserId!==owner.userId&&!active.has(request.targetUserId)&&!pendingTargets.has(request.targetUserId);
    case 'accept-invitation':{
      const i=state.invitations.find(v=>v.invitationId===request.invitationId);
      return !!i&&i.targetUserId===actor.userId&&!membership&&pending(i);
    }
    case 'revoke-invitation':{
      const i=state.invitations.find(v=>v.invitationId===request.invitationId);
      return isOwner&&!!i&&pending(i);
    }
    case 'grant-account-read':{
      const target=members.get(request.membershipId);
      return isOwner&&target?.status==='active'&&target.role!=='owner'&&accounts.has(request.accountId)
        &&grants.get(request.membershipId+':'+request.accountId)?.status!=='active';
    }
    case 'revoke-account-read':
      return isOwner&&grants.get(request.membershipId+':'+request.accountId)?.status==='active';
    case 'revoke-member':{
      const target=members.get(request.membershipId);
      return isOwner&&target?.status==='active'&&target.role!=='owner';
    }
    case 'record-shared-expense':
    case 'record-settlement':
      return false;
  }
}
