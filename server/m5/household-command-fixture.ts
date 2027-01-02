import type { Pool,PoolClient } from 'pg';
import { z } from 'zod';
import { createHash,randomUUID } from 'node:crypto';
import { inTransaction } from '../db.ts';
import { qualifyHouseholdAccess } from '../../shared/m5/household-access.ts';

/** Trusted synthetic test harness only. This is NOT a real authentication
 * mechanism: caller data is a fixture oracle; never expose it over a route or
 * trust a client's verified flag. It is disabled outside one isolated CI
 * branch and a dedicated disposable DB role. No message, token, user account,
 * personal ledger, household financial posting, or settlement is created. */
const id=z.uuid().transform(v=>v.toLowerCase());
const actorInput=z.strictObject({syntheticOnly:z.literal(true),verified:z.literal(true),householdId:id,principalId:id,generationId:id.nullable()});
const command=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('invite'),targetUserId:id,role:z.enum(['member','viewer']),expiresAt:z.iso.datetime({precision:3})}),
  z.strictObject({kind:z.literal('accept-invitation'),invitationId:id}),
  z.strictObject({kind:z.literal('revoke-invitation'),invitationId:id}),
  z.strictObject({kind:z.literal('grant-account-read'),membershipId:id,accountId:id}),
  z.strictObject({kind:z.literal('revoke-account-read'),membershipId:id,accountId:id}),
  z.strictObject({kind:z.literal('revoke-member'),membershipId:id}),
]);
const receiptShape=z.strictObject({kind:z.enum(['invite','accept-invitation','revoke-invitation','grant-account-read','revoke-account-read','revoke-member']),
  generationId:id,invitationId:id.optional(),membershipId:id.optional(),accountId:id.optional()});
type Receipt=z.infer<typeof receiptShape>;
type Member={householdId:string;membershipId:string;userId:string;role:'owner'|'member'|'viewer';status:'active'|'revoked'};
type Invite={householdId:string;invitationId:string;createdByMembershipId:string;targetUserId:string;role:'member'|'viewer';status:string;createdAt:string;expiresAt:string};
function denied():never{throw new Error('fixture_command_denied');}
function mismatch():never{throw new Error('fixture_idempotency_mismatch');}
function fixtureProcess(){
  const protocol=process.env.GITHUB_REF==='refs/heads/m5-household-command-protocol-qualification'&&process.env.EXPENSEER_CI_M5_HOUSEHOLD_COMMAND_HTTP===undefined&&process.env.EXPENSEER_CI_M5_HOUSEHOLD_MANAGEMENT_UI===undefined;
  const http=process.env.GITHUB_REF==='refs/heads/m5-household-command-http-qualification'&&process.env.EXPENSEER_CI_M5_HOUSEHOLD_COMMAND_HTTP==='1'&&process.env.EXPENSEER_CI_M5_HOUSEHOLD_MANAGEMENT_UI===undefined;
  const ui=process.env.GITHUB_REF==='refs/heads/m5-household-management-ui-qualification'&&process.env.EXPENSEER_CI_M5_HOUSEHOLD_COMMAND_HTTP==='1'&&process.env.EXPENSEER_CI_M5_HOUSEHOLD_MANAGEMENT_UI==='1';
  if(process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REF_TYPE!=='branch'
    ||(!protocol&&!http&&!ui)||process.env.EXPENSEER_CI_M5_HOUSEHOLD_COMMANDS!=='1'
    ||process.env.DATABASE_URL!==undefined||process.platform!=='linux'||process.getuid?.()===0)throw new Error('Disposable household command qualification required.');
}
async function fixtureIdentity(c:PoolClient){
  const r=await c.query(`SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=current_user AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole
    AND current_database()='expenseer_test' AND current_user='expenseer_test' AND current_user=session_user
    AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432 AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')
    AND current_setting('transaction_isolation')='read committed' AND current_setting('transaction_read_only')='off'`);
  if(r.rowCount!==1)throw new Error('Disposable household command transaction required.');
}
async function fixtureSnapshot(c:PoolClient,householdId:string){
  const privateWorkspaceIds=(await c.query<{id:string}>('SELECT id FROM public.workspaces ORDER BY id LIMIT 101')).rows.map(r=>r.id);
  const memberships=(await c.query<Member>(`SELECT household_id AS "householdId",membership_id AS "membershipId",principal_id AS "userId",role,status
    FROM expenseer_household_fixture.memberships WHERE household_id=$1 ORDER BY membership_id LIMIT 101`,[householdId])).rows;
  const accounts=(await c.query(`SELECT household_id AS "householdId",account_id AS "accountId",ledger_kind AS "ledgerKind"
    FROM expenseer_household_fixture.accounts WHERE household_id=$1 ORDER BY account_id LIMIT 101`,[householdId])).rows;
  const grants=(await c.query(`SELECT household_id AS "householdId",membership_id AS "membershipId",account_id AS "accountId",permission,status
    FROM expenseer_household_fixture.grants WHERE household_id=$1 ORDER BY membership_id,account_id LIMIT 1001`,[householdId])).rows;
  const invitations=(await c.query<Invite>(`SELECT household_id AS "householdId",invitation_id AS "invitationId",created_by_membership_id AS "createdByMembershipId",
    target_principal_id AS "targetUserId",role,status,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
    to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "expiresAt"
    FROM expenseer_household_fixture.invitations WHERE household_id=$1 ORDER BY invitation_id LIMIT 101`,[householdId])).rows;
  // Use server fixture wall time after acquiring the command lock (transaction
  // start time could precede a long lock wait). Not provided by the caller.
  const asOf=(await c.query<{at:string}>(`SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)).rows[0].at;
  return {syntheticOnly:true,householdId,privateWorkspaceIds,memberships,accounts,grants,invitations,asOf};
}
export function executeHouseholdFixtureCommand(pool:Pool,rawActor:unknown,rawKey:unknown,rawCommand:unknown):Promise<Receipt>{
  fixtureProcess();
  const actor=actorInput.parse(rawActor),requestId=id.parse(rawKey),input=command.parse(rawCommand);
  const {householdId,principalId}=actor;
  const hash=createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return inTransaction(pool,async c=>{
    await fixtureIdentity(c);
    // Serialize every fixture command on one household. Read committed
    // queries after the lock observe the preceding committed generation.
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:household-fixture:command:v1:' || ($1::uuid)::text,0))",[householdId]);
    const household=await c.query('SELECT id FROM expenseer_household_fixture.households WHERE id=$1 FOR UPDATE',[householdId]);
    if(household.rowCount!==1)denied();
    const state=await fixtureSnapshot(c,householdId);
    const session={syntheticOnly:true,verified:true,householdId,userId:principalId};
    const active=state.memberships.find(m=>m.userId===principalId&&m.status==='active');
    // Validate complete snapshot even on replay; a malformed or cross-scope
    // snapshot cannot authorize returning a remembered receipt.
    qualifyHouseholdAccess(state,session,{kind:'record-settlement'});
    if(input.kind==='accept-invitation'){
      if(actor.generationId!==null)denied();
    }else if(!active||active.role!=='owner'||actor.generationId!==active.membershipId)denied();
    const old=(await c.query<{generationId:string;operation:string;payloadHash:string;receipt:unknown}>(`SELECT generation_id AS "generationId",operation,payload_sha256 AS "payloadHash",receipt
      FROM expenseer_household_fixture.command_receipts WHERE household_id=$1 AND principal_id=$2 AND request_id=$3`,[householdId,principalId,requestId])).rows[0];
    if(old){
      if(!active||active.membershipId!==old.generationId)denied();
      if(old.operation!==input.kind||old.payloadHash!==hash)mismatch();
      const saved=receiptShape.parse(old.receipt);
      if(saved.kind!==input.kind||saved.generationId!==old.generationId)denied();
      return saved;
    }
    const action=input.kind==='invite'?{kind:input.kind,targetUserId:input.targetUserId,role:input.role}:input;
    if(!qualifyHouseholdAccess(state,session,action))denied();
    let receipt:Receipt;
    let receiptRole:Member['role'];
    if(input.kind==='accept-invitation'){
      const invite=state.invitations.find(i=>i.invitationId===input.invitationId);
      if(!invite)denied();
      const newGeneration=randomUUID();
      await c.query("INSERT INTO expenseer_household_fixture.memberships(household_id,membership_id,principal_id,role,status) VALUES($1,$2,$3,$4,'active')",[householdId,newGeneration,principalId,invite.role]);
      const changed=await c.query("UPDATE expenseer_household_fixture.invitations SET status='accepted',accepted_membership_id=$3 WHERE household_id=$1 AND invitation_id=$2 AND status='pending'",[householdId,input.invitationId,newGeneration]);
      if(changed.rowCount!==1)denied();
      receiptRole=invite.role;
      receipt={kind:input.kind,generationId:newGeneration,invitationId:input.invitationId,membershipId:newGeneration};
    }else{
      if(!active)denied();
      const generationId=active.membershipId;receiptRole=active.role;
      if(input.kind==='invite'){
        const expires=Date.parse(input.expiresAt),now=Date.parse(state.asOf);
        if(!Number.isFinite(expires)||expires<=now||expires-now>7*24*60*60*1000)denied();
        const invitationId=randomUUID();
        await c.query(`INSERT INTO expenseer_household_fixture.invitations(household_id,invitation_id,created_by_membership_id,target_principal_id,role,status,created_at,expires_at)
          VALUES($1,$2,$3,$4,$5,'pending',$6,$7)`,[householdId,invitationId,generationId,input.targetUserId,input.role,state.asOf,input.expiresAt]);
        receipt={kind:input.kind,generationId,invitationId};
      }else if(input.kind==='revoke-invitation'){
        const changed=await c.query("UPDATE expenseer_household_fixture.invitations SET status='revoked' WHERE household_id=$1 AND invitation_id=$2 AND status='pending'",[householdId,input.invitationId]);
        if(changed.rowCount!==1)denied();receipt={kind:input.kind,generationId,invitationId:input.invitationId};
      }else if(input.kind==='grant-account-read'){
        const target=state.memberships.find(m=>m.membershipId===input.membershipId);
        if(!target)denied();
        await c.query(`INSERT INTO expenseer_household_fixture.grants(household_id,membership_id,member_role,account_id,status) VALUES($1,$2,$3,$4,'active')
          ON CONFLICT(household_id,membership_id,account_id) DO UPDATE SET status='active'`,[householdId,input.membershipId,target.role,input.accountId]);
        receipt={kind:input.kind,generationId,membershipId:input.membershipId,accountId:input.accountId};
      }else if(input.kind==='revoke-account-read'){
        const changed=await c.query("UPDATE expenseer_household_fixture.grants SET status='revoked' WHERE household_id=$1 AND membership_id=$2 AND account_id=$3 AND status='active'",[householdId,input.membershipId,input.accountId]);
        if(changed.rowCount!==1)denied();receipt={kind:input.kind,generationId,membershipId:input.membershipId,accountId:input.accountId};
      }else{
        const changed=await c.query("UPDATE expenseer_household_fixture.memberships SET status='revoked' WHERE household_id=$1 AND membership_id=$2 AND role<>'owner' AND status='active'",[householdId,input.membershipId]);
        if(changed.rowCount!==1)denied();receipt={kind:input.kind,generationId,membershipId:input.membershipId};
      }
    }
    await c.query(`INSERT INTO expenseer_household_fixture.command_receipts(household_id,principal_id,generation_id,generation_role,request_id,operation,payload_sha256,receipt)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,[householdId,principalId,receipt.generationId,receiptRole,requestId,input.kind,hash,JSON.stringify(receipt)]);
    return receipt;
  });
}
