import assert from 'node:assert/strict';
import test from 'node:test';
import { qualifyHouseholdAccess } from '../shared/m5/household-access.ts';

const id=(n:number)=>'20000000-0000-4000-8000-'+String(n).padStart(12,'0');
const householdId=id(1),otherHousehold=id(2),personal=id(3),scope={householdId};
const owner={...scope,membershipId:id(10),userId:id(20),role:'owner',status:'active'};
const member={...scope,membershipId:id(11),userId:id(21),role:'member',status:'active'};
const viewer={...scope,membershipId:id(12),userId:id(22),role:'viewer',status:'active'};
const revoked={...scope,membershipId:id(13),userId:id(23),role:'member',status:'revoked'};
const first={...scope,accountId:id(30),ledgerKind:'household'},second={...scope,accountId:id(31),ledgerKind:'household'};
const firstGrant={...scope,accountId:first.accountId,membershipId:member.membershipId,permission:'read',status:'active'};
const viewerGrant={...firstGrant,membershipId:viewer.membershipId};
const staleGrant={...firstGrant,membershipId:revoked.membershipId};
const invite={...scope,invitationId:id(40),createdByMembershipId:owner.membershipId,targetUserId:revoked.userId,role:'member',status:'pending',
  createdAt:'2026-01-01T00:00:00.000Z',expiresAt:'2026-01-03T00:00:00.000Z'};
const state={...scope,syntheticOnly:true,asOf:'2026-01-02T00:00:00.000Z',privateWorkspaceIds:[personal],
  memberships:[owner,member,viewer,revoked],accounts:[first,second],grants:[firstGrant,viewerGrant,staleGrant],invitations:[invite]};
const session=(userId:string)=>({...scope,syntheticOnly:true,verified:true,userId});
const decide=(userId:string,action:unknown,patch:Record<string,unknown>={})=>qualifyHouseholdAccess({...state,...patch},session(userId),action);
const read=(accountId:string)=>({kind:'read-account',accountId});

test('household account reads are separate from private workspaces and explicit per-member grants',()=>{
  assert.equal(decide(owner.userId,read(first.accountId)),true);
  assert.equal(decide(owner.userId,read(second.accountId)),true);
  assert.equal(decide(member.userId,read(first.accountId)),true);
  assert.equal(decide(member.userId,read(second.accountId)),false);
  assert.equal(decide(viewer.userId,read(first.accountId)),true);
  assert.equal(decide(viewer.userId,read(second.accountId)),false);
  assert.equal(decide(revoked.userId,read(first.accountId)),false);
  assert.equal(decide(id(99),read(first.accountId)),false);
  assert.equal(decide(owner.userId,read(personal)),false);
  assert.equal(qualifyHouseholdAccess(state,{...session(owner.userId),householdId:otherHousehold},read(first.accountId)),false);
});

test('only active single owner may manage invitations and exact per-account read grants; no writes',()=>{
  const inviteNew={kind:'invite',targetUserId:id(98),role:'viewer'};
  const grant={kind:'grant-account-read',membershipId:member.membershipId,accountId:second.accountId};
  const revoke={kind:'revoke-account-read',membershipId:member.membershipId,accountId:first.accountId};
  const revokeMember={kind:'revoke-member',membershipId:member.membershipId};
  for(const a of [inviteNew,grant,revoke,revokeMember,{kind:'revoke-invitation',invitationId:invite.invitationId}]){
    assert.equal(decide(owner.userId,a),true);
    for(const other of [member,viewer,revoked])assert.equal(decide(other.userId,a),false);
  }
  for(const a of [{...inviteNew,targetUserId:member.userId},{...inviteNew,targetUserId:owner.userId},{...inviteNew,targetUserId:invite.targetUserId},
    {...grant,membershipId:revoked.membershipId},{...grant,membershipId:owner.membershipId},{...grant,accountId:personal},
    {...grant,accountId:first.accountId},{...revokeMember,membershipId:owner.membershipId},{...revoke,accountId:second.accountId}])assert.equal(decide(owner.userId,a),false);
  for(const m of [owner,member,viewer])for(const a of [{kind:'record-shared-expense',accountId:first.accountId},{kind:'record-settlement'}])assert.equal(decide(m.userId,a),false);
});

test('invitation acceptance is target-bound, time-bound and never grants an account by itself',()=>{
  const accept={kind:'accept-invitation',invitationId:invite.invitationId};
  assert.equal(decide(revoked.userId,accept),true);
  for(const other of [owner,member,viewer])assert.equal(decide(other.userId,accept),false);
  assert.equal(decide(revoked.userId,accept,{asOf:invite.expiresAt}),false);
  assert.equal(decide(revoked.userId,accept,{invitations:[{...invite,status:'revoked'}]}),false);
  assert.equal(decide(revoked.userId,accept,{invitations:[{...invite,status:'accepted'}]}),false);
  assert.equal(decide(revoked.userId,read(first.accountId)),false);
  const rejoined={...revoked,membershipId:id(14),status:'active'};
  const refreshed={memberships:[...state.memberships,rejoined],invitations:[{...invite,status:'accepted'}]};
  assert.equal(decide(rejoined.userId,accept,refreshed),false);
  assert.equal(decide(rejoined.userId,read(first.accountId),refreshed),false); // old grant cannot resurrect
  assert.equal(decide(rejoined.userId,read(first.accountId),{...refreshed,grants:[...state.grants,{...staleGrant,membershipId:rejoined.membershipId}]}),true);
});

test('grant revocation and membership revocation fail closed across fresh decisions',()=>{
  assert.equal(decide(member.userId,read(first.accountId)),true);
  assert.equal(decide(member.userId,read(first.accountId),{grants:[{...firstGrant,status:'revoked'},viewerGrant,staleGrant]}),false);
  assert.equal(decide(member.userId,read(first.accountId),{memberships:[owner,{...member,status:'revoked'},viewer,revoked]}),false);
  assert.equal(decide(viewer.userId,read(first.accountId)),true);
});

test('invalid scope, duplicate records, forged authority and unknown attributes are rejected',()=>{
  const ask=read(first.accountId);
  for(const patch of [
    {syntheticOnly:false},{privateWorkspaceIds:[householdId]},{privateWorkspaceIds:[personal,personal]},
    {accounts:[{...first,ledgerKind:'personal'},second]},{accounts:[{...first,householdId:otherHousehold},second]},
    {accounts:[first,first]},{memberships:[owner,owner]},{memberships:[{...owner,status:'revoked'},member]},
    {memberships:[owner,{...member,role:'owner'}]},{memberships:[owner,member,{...member,membershipId:id(99)}]},
    {grants:[firstGrant,firstGrant]},{grants:[{...firstGrant,membershipId:id(99)}]},{grants:[{...firstGrant,accountId:personal}]},
    {grants:[{...firstGrant,permission:'write'}]},{grants:[{...firstGrant,householdId:otherHousehold}]},
    {invitations:[invite,{...invite,invitationId:id(99)}]},{invitations:[{...invite,createdByMembershipId:member.membershipId}]},
    {invitations:[{...invite,targetUserId:member.userId}]},{invitations:[{...invite,role:'owner'}]},
    {invitations:[{...invite,expiresAt:invite.createdAt}]},{invitations:[{...invite,createdAt:'2026-01-03T00:00:00.000Z'}]},
    {invitations:[{...invite,email:'fictional@example.test'}]},
  ])assert.throws(()=>decide(owner.userId,ask,patch));
  assert.throws(()=>qualifyHouseholdAccess(state,{...session(owner.userId),verified:false},ask));
  assert.throws(()=>qualifyHouseholdAccess(state,{...session(owner.userId),role:'owner'},ask));
  assert.throws(()=>qualifyHouseholdAccess(state,session(owner.userId),{kind:'grant-account-read',accountId:first.accountId,membershipId:member.membershipId,permission:'write'}));
});

test('qualification never mutates or returns financial/identity data',()=>{
  const before=JSON.stringify(state);
  assert.equal(decide(owner.userId,read(first.accountId)),true);
  assert.equal(decide(owner.userId,{kind:'invite',targetUserId:id(99),role:'member'}),true);
  assert.equal(JSON.stringify(state),before);
});
