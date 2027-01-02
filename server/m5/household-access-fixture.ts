import type { Pool } from 'pg';
import { z } from 'zod';
import { inTransaction } from '../db.ts';
import { qualifyHouseholdAccess } from '../../shared/m5/household-access.ts';

const fixture=z.strictObject({syntheticOnly:z.literal(true),verified:z.literal(true),householdId:z.uuid(),userId:z.uuid(),asOf:z.iso.datetime({precision:3})});
/** Read-only synthetic M5 permission rehearsal; never import into runtime auth.
 * Caller-provided IDs are fixture inputs, not real session authority.
 * Separate namespace intentionally not part of the v4 catalogue or exporter.
 * No stored financial record, invitation delivery or mutation service. */
export function readHouseholdFixtureDecision(pool:Pool,raw:unknown,action:unknown){
  if(process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REF_TYPE!=='branch'
    ||process.env.GITHUB_REF!=='refs/heads/m5-household-storage-qualification'||process.env.EXPENSEER_CI_M5_HOUSEHOLD_STORAGE!=='1'
    ||process.env.DATABASE_URL!==undefined||process.platform!=='linux'||process.getuid?.()===0)throw new Error('Disposable household qualification required.');
  const actor=fixture.parse(raw),householdId=actor.householdId.toLowerCase();
  return inTransaction(pool,async c=>{
    const identity=await c.query(`SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=current_user AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole
      AND current_database()='expenseer_test' AND current_user='expenseer_test' AND current_user=session_user
      AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432 AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')
      AND current_setting('transaction_isolation')='repeatable read' AND current_setting('transaction_read_only')='on'`);
    if(identity.rowCount!==1)throw new Error('Disposable read-only household snapshot required.');
    const household=await c.query('SELECT id FROM expenseer_household_fixture.households WHERE id=$1',[householdId]);
    if(household.rowCount!==1)return false;
    const privateWorkspaceIds=(await c.query<{id:string}>('SELECT id FROM public.workspaces ORDER BY id LIMIT 101')).rows.map(r=>r.id);
    const memberships=(await c.query(`SELECT household_id AS "householdId",membership_id AS "membershipId",principal_id AS "userId",role,status
      FROM expenseer_household_fixture.memberships WHERE household_id=$1 ORDER BY membership_id LIMIT 101`,[householdId])).rows;
    const accounts=(await c.query(`SELECT household_id AS "householdId",account_id AS "accountId",ledger_kind AS "ledgerKind"
      FROM expenseer_household_fixture.accounts WHERE household_id=$1 ORDER BY account_id LIMIT 101`,[householdId])).rows;
    const grants=(await c.query(`SELECT household_id AS "householdId",membership_id AS "membershipId",account_id AS "accountId",permission,status
      FROM expenseer_household_fixture.grants WHERE household_id=$1 ORDER BY membership_id,account_id LIMIT 1001`,[householdId])).rows;
    const invitations=(await c.query(`SELECT household_id AS "householdId",invitation_id AS "invitationId",created_by_membership_id AS "createdByMembershipId",
      target_principal_id AS "targetUserId",role,status,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "expiresAt"
      FROM expenseer_household_fixture.invitations WHERE household_id=$1 ORDER BY invitation_id LIMIT 101`,[householdId])).rows;
    return qualifyHouseholdAccess({syntheticOnly:true,householdId,asOf:actor.asOf,privateWorkspaceIds,memberships,accounts,grants,invitations},
      {syntheticOnly:true,verified:true,householdId,userId:actor.userId},action);
  },true);
}
