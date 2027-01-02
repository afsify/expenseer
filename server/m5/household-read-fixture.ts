import type { Pool } from 'pg';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { inTransaction } from '../db.ts';
import { qualifyHouseholdAccess } from '../../shared/m5/household-access.ts';

const fixture=z.strictObject({householdId:z.uuid(),userId:z.uuid(),generationId:z.uuid()});
/** Synthetic-only HTTP read view, not runtime authentication. */
function fixtureProcess(){
  const browser=process.env.GITHUB_REF==='refs/heads/m5-household-read-ui-qualification'&&process.env.EXPENSEER_CI_M5_HOUSEHOLD_READ_UI==='1';
  const http=process.env.GITHUB_REF==='refs/heads/m5-household-read-view-qualification'&&process.env.EXPENSEER_CI_M5_HOUSEHOLD_READ_UI===undefined;
  if(process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REF_TYPE!=='branch'
    ||(!browser&&!http)||process.env.EXPENSEER_CI_M5_HOUSEHOLD_READ!=='1'
    ||process.env.DATABASE_URL!==undefined||process.platform!=='linux'||process.getuid?.()===0)throw new Error('Disposable household qualification required.');
}
function readView(pool:Pool,raw:unknown,requested:string|null,includeRole:boolean){
  fixtureProcess();
  const actor=fixture.parse(raw),householdId=actor.householdId.toLowerCase();
  return inTransaction(pool,async c=>{
    const identity=await c.query(`SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=current_user AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole
      AND current_database()='expenseer_test' AND current_user='expenseer_test' AND current_user=session_user
      AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432 AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')
      AND current_setting('transaction_isolation')='repeatable read' AND current_setting('transaction_read_only')='on'`);
    if(identity.rowCount!==1)throw new Error('Disposable read-only household snapshot required.');
    const household=await c.query('SELECT id FROM expenseer_household_fixture.households WHERE id=$1',[householdId]);
    if(household.rowCount!==1)return null;
    const privateWorkspaceIds=(await c.query<{id:string}>('SELECT id FROM public.workspaces ORDER BY id LIMIT 101')).rows.map(r=>r.id);
    const memberships=(await c.query<{membershipId:string;userId:string;status:string;role:'owner'|'member'|'viewer'}>(`SELECT household_id AS "householdId",membership_id AS "membershipId",principal_id AS "userId",role,status
      FROM expenseer_household_fixture.memberships WHERE household_id=$1 ORDER BY membership_id LIMIT 101`,[householdId])).rows;
    const accounts=(await c.query<{accountId:string}>(`SELECT household_id AS "householdId",account_id AS "accountId",ledger_kind AS "ledgerKind"
      FROM expenseer_household_fixture.accounts WHERE household_id=$1 ORDER BY account_id LIMIT 101`,[householdId])).rows;
    const grants=(await c.query(`SELECT household_id AS "householdId",membership_id AS "membershipId",account_id AS "accountId",permission,status
      FROM expenseer_household_fixture.grants WHERE household_id=$1 ORDER BY membership_id,account_id LIMIT 1001`,[householdId])).rows;
    const invitations=(await c.query(`SELECT household_id AS "householdId",invitation_id AS "invitationId",created_by_membership_id AS "createdByMembershipId",
      target_principal_id AS "targetUserId",role,status,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt",
      to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "expiresAt"
      FROM expenseer_household_fixture.invitations WHERE household_id=$1 ORDER BY invitation_id LIMIT 101`,[householdId])).rows;
    const asOf=(await c.query<{at:string}>(`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)).rows[0].at;
    const state={syntheticOnly:true,householdId,asOf,privateWorkspaceIds,memberships,accounts,grants,invitations};
    const session={syntheticOnly:true,verified:true,householdId,userId:actor.userId};
    // Validate the entire bounded snapshot even if the caller has zero visible accounts.
    qualifyHouseholdAccess(state,session,{kind:'record-settlement'});
    const active=memberships.find(m=>m.userId===actor.userId&&m.membershipId===actor.generationId&&m.status==='active');
    if(!active)return null;
    const role=includeRole?{role:active.role}:{};
    const visible=accounts.filter(a=>qualifyHouseholdAccess(state,session,{kind:'read-account',accountId:a.accountId}))
      .map(a=>({accountId:a.accountId,ledgerKind:'household'}));
    if(requested===null)return {syntheticOnly:true,householdId,...role,accounts:visible};
    const account=visible.find(a=>a.accountId===requested);
    return account?{syntheticOnly:true,householdId,...role,account}:null;
  },true);
}

/** No app import, no production route registration, no real users, and no token
 * persistence. The CI harness provisions an in-memory fixture identity map.
 * Requests cannot choose actor, membership generation, or household scope.
 * Fresh read-only database snapshot per request; no cache or financial fields. */
export async function createHouseholdFixtureReadServer(pool:Pool,identities:readonly unknown[],browserBundle?:Buffer){
  fixtureProcess();
  const uiMode=process.env.GITHUB_REF==='refs/heads/m5-household-read-ui-qualification';
  if(uiMode!==Boolean(browserBundle)||browserBundle&&(browserBundle.length<1||browserBundle.length>2000000))throw new Error('Fixture UI bundle required only in UI branch.');
  if(identities.length<1||identities.length>100)throw new Error('Fixture identity bound.');
  const actors=new Map<string,z.infer<typeof fixture>>();
  const credentials=identities.map(raw=>{
    const actor=fixture.parse(raw),token=randomBytes(32).toString('hex');
    actors.set(token,actor);return token;
  });
  const server=createServer(async(req,res)=>{
    const reply=(status:number,body:unknown)=>{
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
      res.end(JSON.stringify(body));
    };
    const denied=()=>reply(404,{error:'not_found'});
    try{
      if(req.socket.remoteAddress!=='127.0.0.1'||req.method!=='GET'||req.headers['content-length']||req.headers['transfer-encoding']){denied();return;}
      if(uiMode&&browserBundle&&(req.url==='/fixture-ui'||req.url==='/fixture-ui.js')){
        res.writeHead(200,{'Content-Type':req.url==='/fixture-ui'?'text/html; charset=utf-8':'text/javascript; charset=utf-8','Cache-Control':'no-store',
          'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"});
        res.end(req.url==='/fixture-ui'?'<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Shared accounts fixture</title><div id="root"></div><script src="/fixture-ui.js" defer></script></html>':browserBundle);return;
      }
      const auth=req.headers.authorization;
      const actor=auth?.startsWith('Bearer ')?actors.get(auth.slice(7)):undefined;
      if(!actor){reply(401,{error:'unauthorized'});return;}
      const match=/^\/fixture\/household\/accounts(?:\/([a-f0-9-]{36}))?$/.exec(req.url??'');
      if(!match){denied();return;}
      const requested=match[1]===undefined?null:z.uuid().safeParse(match[1]);
      if(requested!==null&&!requested.success){denied();return;}
      const result=await readView(pool,actor,requested===null?null:requested.data,uiMode);
      if(result===null){denied();return;}
      reply(200,result);
    }catch{
      reply(503,{error:'fixture_unavailable'});
    }
  });
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>{server.off('error',reject);resolve();});
  });
  const port=(server.address() as AddressInfo).port;
  return {base:'http://127.0.0.1:'+port,credentials,close:()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))};
}
