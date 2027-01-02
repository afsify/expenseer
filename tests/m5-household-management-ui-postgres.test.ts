import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { localDatabaseUrl } from '../server/config.ts';
import { database,inTransaction } from '../server/db.ts';
import { migrate } from '../server/migrate.ts';
import { withHouseholdBrowser } from './fixtures/household-browser.ts';
import { createHouseholdFixtureCommandServer } from '../server/m5/household-command-http-fixture.ts';
import { executeHouseholdFixtureCommand } from '../server/m5/household-command-fixture.ts';

test('disposable household management React view confirms and replays fixture commands',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.GITHUB_REF_TYPE,'branch');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m5-household-management-ui-qualification');assert.equal(process.env.EXPENSEER_CI_M5_HOUSEHOLD_COMMANDS,'1');
  assert.equal(process.env.EXPENSEER_CI_M5_HOUSEHOLD_COMMAND_HTTP,'1');
  assert.equal(process.env.EXPENSEER_CI_M5_HOUSEHOLD_MANAGEMENT_UI,'1');
  const bundlePath=process.env.EXPENSEER_M5_UI_BUNDLE;
  assert.ok(bundlePath&&bundlePath.endsWith('/household-management.js'));
  const bundle=await readFile(bundlePath);
  const url=localDatabaseUrl(process.env.TEST_DATABASE_URL,'expenseer_test'),target=new URL(url);
  assert.equal(target.hostname,'127.0.0.1');assert.equal(target.port,'55432');assert.equal(target.username,'expenseer_test');assert.match(target.password,/^[A-F0-9]{48}$/);
  const pool=database(url);
  const id=(n:number)=>'40000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const household=id(1),otherHousehold=id(2),owner=id(10),foreignOwner=id(11),targetUser=id(12),otherUser=id(13);
  const ownerM=id(20),foreignM=id(21),account=id(30),foreignAccount=id(31);
  const actor=(principalId:string,generationId:string|null,householdId=household)=>({syntheticOnly:true,verified:true,householdId,principalId,generationId});
  const own=actor(owner,ownerM),candidate=actor(targetUser,null);
  let http:Awaited<ReturnType<typeof createHouseholdFixtureCommandServer>>|undefined;
  const credentials=new Map<string,{bearer:string;csrf:string}>();
  const session=(actor:unknown)=>{
    const k=JSON.stringify(actor),found=credentials.get(k);
    if(found)return found;
    assert.ok(http);const generated=http.issueFixtureSession(actor);credentials.set(k,generated);return generated;
  };
  const post=async(who:unknown,input:unknown,key=randomUUID(),overrides:Record<string,string>={})=>{
    assert.ok(http);
    const {bearer,csrf}=session(who);
    return fetch(http.base+'/fixture/household/commands',{method:'POST',redirect:'error',headers:{
      Origin:http.base,Authorization:'Bearer '+bearer,'X-CSRF-Token':csrf,'Idempotency-Key':key,'Content-Type':'application/json',...overrides,
    },body:JSON.stringify(input)});
  };
  const run=async(who:unknown,input:unknown,key=randomUUID()):Promise<Awaited<ReturnType<typeof executeHouseholdFixtureCommand>>>=>{
    const response=await post(who,input,key);
    assert.equal(response.headers.get('cache-control'),'no-store');
    const body=await response.json() as {error?:string;syntheticOnly?:boolean;receipt?:Awaited<ReturnType<typeof executeHouseholdFixtureCommand>>};
    if(response.status===403&&body.error==='command_denied')throw new Error('fixture_command_denied');
    if(response.status===409&&body.error==='idempotency_mismatch')throw new Error('fixture_idempotency_mismatch');
    if(response.status===400&&body.error==='invalid_command')throw new Error('fixture_invalid_command');
    assert.equal(response.status,200);assert.equal(body.syntheticOnly,true);assert.ok(body.receipt);return body.receipt;
  };
  const denied=/fixture_command_denied/,mismatch=/fixture_idempotency_mismatch/;
  try{
    assert.equal((await migrate(pool)).length,12);
    const schema=async()=>(await pool.query(`SELECT c.relname,x.conname,pg_get_constraintdef(x.oid) AS definition FROM pg_constraint x
      JOIN pg_class c ON c.oid=x.conrelid WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname,x.conname`)).rows;
    const personal=await schema();
    for(const name of ['household-access-fixture.sql','household-command-fixture.sql']){
      const ddl=await readFile(new URL('../server/m5/'+name,import.meta.url),'utf8');await inTransaction(pool,async c=>{await c.query(ddl);});
    }
    await inTransaction(pool,async c=>{
      await c.query('INSERT INTO expenseer_household_fixture.households(id,owner_membership_id) VALUES($1,$2),($3,$4)',[household,ownerM,otherHousehold,foreignM]);
      await c.query("INSERT INTO expenseer_household_fixture.memberships(household_id,membership_id,principal_id,role,status) VALUES($1,$2,$3,'owner','active'),($4,$5,$6,'owner','active')",[household,ownerM,owner,otherHousehold,foreignM,foreignOwner]);
      await c.query('INSERT INTO expenseer_household_fixture.accounts(household_id,account_id) VALUES($1,$2),($3,$4)',[household,account,otherHousehold,foreignAccount]);
    });
    const expiry=(await pool.query<{at:string}>(`SELECT to_char((clock_timestamp()+interval '1 day') AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`)).rows[0].at;
    const invite={kind:'invite',targetUserId:targetUser,role:'member',expiresAt:expiry};
    const cfg=process.env.EXPENSEER_CI_M5_HOUSEHOLD_COMMANDS;delete process.env.EXPENSEER_CI_M5_HOUSEHOLD_COMMANDS;
    try{assert.throws(()=>executeHouseholdFixtureCommand(pool,own,randomUUID(),invite),/Disposable household command qualification required/);
      await assert.rejects(createHouseholdFixtureCommandServer(pool),/Disposable household HTTP command qualification required/);}
    finally{process.env.EXPENSEER_CI_M5_HOUSEHOLD_COMMANDS=cfg;}
    http=await createHouseholdFixtureCommandServer(pool,bundle);
    const bad=async(input:unknown,headers:Record<string,string>,status:number,error:string)=>{
      const response=await post(own,input,randomUUID(),headers);
      assert.equal(response.status,status);assert.equal(response.headers.get('cache-control'),'no-store');assert.deepEqual(await response.json(),{error});
    };
    await bad(invite,{Origin:'http://127.0.0.1:9'},403,'origin_denied');
    await bad(invite,{Origin:''},403,'origin_denied');
    await bad(invite,{Authorization:'Bearer '+('0'.repeat(64))},401,'unauthorized');
    await bad(invite,{'X-CSRF-Token':session(candidate).csrf},403,'csrf_denied');
    await bad(invite,{'X-CSRF-Token':''},403,'csrf_denied');
    await bad(invite,{'Idempotency-Key':'invalid'},400,'invalid_command');
    await bad(invite,{'Content-Type':'text/plain'},400,'invalid_command');
    await bad({...invite,actor:own},{},400,'invalid_command');
    await bad({...invite,oversized:'x'.repeat(9000)},{},413,'invalid_command');
    const otherPath=await fetch(http.base+'/fixture/household/commands',{headers:{Connection:'close'}});
    assert.equal(otherPath.status,404);await otherPath.json();
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM expenseer_household_fixture.command_receipts')).rows[0].count,0);
    await assert.rejects(run(actor(owner,foreignM),invite),denied);
    await assert.rejects(run(actor(foreignOwner,foreignM),invite),denied);
    const raced=await Promise.allSettled([run(own,invite),run(own,invite)]);
    const success=raced.filter(r=>r.status==='fulfilled'),failure=raced.filter(r=>r.status==='rejected');
    assert.equal(success.length,1);assert.equal(failure.length,1);assert.match(String(failure[0].reason),denied);
    const issued=success[0].value;assert.ok(issued.invitationId);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM expenseer_household_fixture.invitations WHERE household_id=$1',[household])).rows[0].count,1);
    const accept={kind:'accept-invitation',invitationId:issued.invitationId};
    await assert.rejects(run(actor(otherUser,null),accept),denied);
    await assert.rejects(run(actor(targetUser,ownerM),accept),denied);
    const acceptKey=randomUUID();
    const joined=await run(candidate,accept,acceptKey);assert.ok(joined.membershipId);
    assert.deepEqual(await run(candidate,accept,acceptKey),joined);
    await assert.rejects(run(candidate,accept,randomUUID()),denied);
    await assert.rejects(run(candidate,{...accept,invitationId:id(99)},acceptKey),mismatch);
    const active=actor(targetUser,joined.generationId);
    await assert.rejects(run(active,{kind:'grant-account-read',membershipId:joined.generationId,accountId:account}),denied);
    const grant={kind:'grant-account-read',membershipId:joined.generationId,accountId:account},grantKey=randomUUID();
    await assert.rejects(run(own,{...grant,accountId:foreignAccount}),denied);
    // HTTP headers are emitted only after durable commit. Discard the first
    // response body then retry the exact same key and payload.
    const lost=await post(own,grant,grantKey);assert.equal(lost.status,200);await lost.body?.cancel();
    const granted=await run(own,grant,grantKey);
    assert.deepEqual(await run(own,grant,grantKey),granted);
    await assert.rejects(run(own,{...grant,accountId:foreignAccount},grantKey),mismatch);
    assert.equal((await pool.query('SELECT status FROM expenseer_household_fixture.grants WHERE household_id=$1 AND membership_id=$2',[household,joined.generationId])).rows[0].status,'active');
    const revoke={kind:'revoke-account-read',membershipId:joined.generationId,accountId:account};
    await run(own,revoke);
    assert.equal((await pool.query('SELECT status FROM expenseer_household_fixture.grants WHERE household_id=$1 AND membership_id=$2',[household,joined.generationId])).rows[0].status,'revoked');
    await run(own,grant); // explicit regrant on active generation
    await run(own,{kind:'revoke-member',membershipId:joined.generationId});
    await assert.rejects(run(candidate,accept,acceptKey),denied);
    await assert.rejects(run(own,grant),denied);
    const newInvite=await run(own,invite);assert.ok(newInvite.invitationId);
    const newAccept={kind:'accept-invitation',invitationId:newInvite.invitationId};
    const rejoinRace=await Promise.allSettled([run(candidate,newAccept),run(candidate,newAccept)]);
    const rejoin=rejoinRace.filter(r=>r.status==='fulfilled'),rejoinFailure=rejoinRace.filter(r=>r.status==='rejected');
    assert.equal(rejoin.length,1);assert.equal(rejoinFailure.length,1);assert.match(String(rejoinFailure[0].reason),denied);
    const newGeneration=rejoin[0].value.generationId;assert.notEqual(newGeneration,joined.generationId);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM expenseer_household_fixture.grants WHERE household_id=$1 AND membership_id=$2',[household,newGeneration])).rows[0].count,0);
    await assert.rejects(run(candidate,accept,acceptKey),denied);
    const revokeInviteInput={kind:'invite',targetUserId:otherUser,role:'viewer',expiresAt:expiry},revokeInviteKey=randomUUID();
    const pending=await run(own,revokeInviteInput,revokeInviteKey);
    assert.deepEqual(await run(own,revokeInviteInput,revokeInviteKey),pending);
    await run(own,{kind:'revoke-invitation',invitationId:pending.invitationId});
    await assert.rejects(run(actor(otherUser,null),{kind:'accept-invitation',invitationId:pending.invitationId}),denied);
    const expiresPast={...revokeInviteInput,expiresAt:'2000-01-01T00:00:00.000Z'};await assert.rejects(run(own,expiresPast),denied);
    await assert.rejects(run(own,{kind:'revoke-member',membershipId:ownerM}),denied);
    await assert.rejects(run(own,{kind:'record-settlement'}),/fixture_invalid_command/);
    // The only receipt rows are for successful commands; all point at their
    // own synthetic principal's generation. No private or real app writes.
    const audit=await pool.query(`SELECT count(*)::integer AS count FROM expenseer_household_fixture.command_receipts r
      JOIN expenseer_household_fixture.memberships m ON m.household_id=r.household_id AND m.membership_id=r.generation_id
      WHERE m.principal_id<>r.principal_id`);assert.equal(audit.rows[0].count,0);
    assert.equal((await pool.query('SELECT count(*)::integer AS count FROM expenseer_household_fixture.command_receipts')).rows[0].count,10);
    await assert.rejects(pool.query("INSERT INTO expenseer_household_fixture.command_receipts(household_id,principal_id,generation_id,generation_role,request_id,operation,payload_sha256,receipt) VALUES($1,$2,$3,'owner',$4,'invite',$5,'{}'::jsonb)",[household,targetUser,ownerM,randomUUID(),'0'.repeat(64)]),{code:'23503'});
    const newTarget=id(14),newTargetActor=actor(newTarget,null);
    const count=async()=>Number((await pool.query('SELECT count(*)::int AS count FROM expenseer_household_fixture.command_receipts')).rows[0].count);
    await withHouseholdBrowser(http.base,async browser=>{
      const review='button[type="submit"]',confirm='[data-testid="confirm-command"]',cancel='[data-testid="cancel-command"]',retry='[data-testid="retry-command"]';
      const notice='[data-testid="command-notice"]',receipt='article[aria-label="Command receipt"]';
      const confirmed=()=>browser.expectText(notice,'Synthetic command confirmed.');
      await browser.openManagement(session(own),'owner',false);
      await browser.fill('input[name="first"]',newTarget);await browser.fill('input[name="expires"]',expiry);
      await browser.click(review);await browser.expectText('aside p','Confirm: Create invitation metadata');await browser.click(cancel);await browser.expectAbsent('aside');assert.equal(await count(),10);
      await browser.click(review);await browser.click(confirm);await confirmed();
      await browser.expectText('[data-testid="receipt-kind"]','invite');const invitationId=await browser.text('[data-testid="receipt-invitation"]');assert.match(invitationId,/^[a-f0-9-]{36}$/);assert.equal(await count(),11);
      await browser.noOverflow();
      await browser.openManagement(session(actor(otherUser,null)),'target',true);
      await browser.fill('input[name="first"]',invitationId);await browser.click(review);await browser.click(confirm);
      await browser.expectText(notice,'Command denied; no new action confirmed.');await browser.expectAbsent(receipt);assert.equal(await count(),11);await browser.noOverflow();
      await browser.openManagement(session(newTargetActor),'target',true);
      await browser.fill('input[name="first"]',invitationId);await browser.click(review);await browser.click(confirm);await confirmed();
      const generation=await browser.text('[data-testid="receipt-generation"]');assert.match(generation,/^[a-f0-9-]{36}$/);
      await browser.expectText('[data-testid="receipt-membership"]',generation);assert.equal(await count(),12);
      // Claiming owner mode in the fixture page cannot authorize a member token.
      await browser.openManagement(session(actor(newTarget,generation)),'owner',false);
      await browser.fill('select[name="operation"]','grant-account-read');await browser.fill('input[name="first"]',generation);await browser.fill('input[name="second"]',account);
      await browser.click(review);await browser.click(confirm);await browser.expectText(notice,'Command denied; no new action confirmed.');await browser.expectAbsent(receipt);assert.equal(await count(),12);
      await browser.openManagement(session(own),'owner',false,true);
      await browser.fill('select[name="operation"]','grant-account-read');await browser.fill('input[name="first"]',generation);await browser.fill('input[name="second"]',account);
      await browser.click(review);await browser.expectText('aside p','Confirm: Grant account read');await browser.click(confirm);
      await browser.expectText(notice,'Outcome unconfirmed. Retry the same command.');await browser.expectAbsent(receipt);assert.equal(await count(),13);
      await browser.click(retry);await confirmed();await browser.expectText('[data-testid="receipt-account"]',account);await browser.expectAbsent(retry);assert.equal(await count(),13);
      await browser.fill('select[name="operation"]','revoke-account-read');await browser.fill('input[name="first"]',generation);await browser.fill('input[name="second"]',account);
      await browser.click(review);await browser.click(confirm);await confirmed();await browser.expectText('[data-testid="receipt-kind"]','revoke-account-read');assert.equal(await count(),14);
      assert.equal((await pool.query('SELECT status FROM expenseer_household_fixture.grants WHERE household_id=$1 AND membership_id=$2 AND account_id=$3',[household,generation,account])).rows[0].status,'revoked');
      await browser.openManagement(session(own),'owner',true);
      await browser.fill('select[name="operation"]','revoke-member');await browser.fill('input[name="first"]',generation);await browser.click(review);await browser.click(confirm);await confirmed();
      await browser.expectText('[data-testid="receipt-kind"]','revoke-member');assert.equal(await count(),15);await browser.noOverflow();
      await browser.openManagement(session(newTargetActor),'target',true);
      await browser.fill('input[name="first"]',invitationId);await browser.click(review);await browser.click(confirm);
      await browser.expectText(notice,'Command denied; no new action confirmed.');await browser.expectAbsent(receipt);assert.equal(await count(),15);
    });
    assert.deepEqual(await schema(),personal);assert.deepEqual(await migrate(pool),[]);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.users')).rows[0].count,0);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.transactions')).rows[0].count,0);
  }finally{try{await http?.close();}finally{await pool.end();}}
});
