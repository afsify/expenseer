import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { localDatabaseUrl } from '../server/config.ts';
import { database,inTransaction } from '../server/db.ts';
import { migrate } from '../server/migrate.ts';
import { executeHouseholdFixtureCommand } from '../server/m5/household-command-fixture.ts';

test('disposable household commands serialize authorization and generation-bound replay',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.GITHUB_REF_TYPE,'branch');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m5-household-command-protocol-qualification');assert.equal(process.env.EXPENSEER_CI_M5_HOUSEHOLD_COMMANDS,'1');
  const url=localDatabaseUrl(process.env.TEST_DATABASE_URL,'expenseer_test'),target=new URL(url);
  assert.equal(target.hostname,'127.0.0.1');assert.equal(target.port,'55432');assert.equal(target.username,'expenseer_test');assert.match(target.password,/^[A-F0-9]{48}$/);
  const pool=database(url);
  const id=(n:number)=>'40000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const household=id(1),otherHousehold=id(2),owner=id(10),foreignOwner=id(11),targetUser=id(12),otherUser=id(13);
  const ownerM=id(20),foreignM=id(21),account=id(30),foreignAccount=id(31);
  const actor=(principalId:string,generationId:string|null,householdId=household)=>({syntheticOnly:true,verified:true,householdId,principalId,generationId});
  const own=actor(owner,ownerM),candidate=actor(targetUser,null);
  const run=(who:unknown,input:unknown,key=randomUUID())=>executeHouseholdFixtureCommand(pool,who,key,input);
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
    try{assert.throws(()=>run(own,invite),/Disposable household command qualification required/);}finally{process.env.EXPENSEER_CI_M5_HOUSEHOLD_COMMANDS=cfg;}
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
    assert.throws(()=>run(own,{kind:'record-settlement'}));
    // The only receipt rows are for successful commands; all point at their
    // own synthetic principal's generation. No private or real app writes.
    const audit=await pool.query(`SELECT count(*)::integer AS count FROM expenseer_household_fixture.command_receipts r
      JOIN expenseer_household_fixture.memberships m ON m.household_id=r.household_id AND m.membership_id=r.generation_id
      WHERE m.principal_id<>r.principal_id`);assert.equal(audit.rows[0].count,0);
    assert.equal((await pool.query('SELECT count(*)::integer AS count FROM expenseer_household_fixture.command_receipts')).rows[0].count,10);
    await assert.rejects(pool.query("INSERT INTO expenseer_household_fixture.command_receipts(household_id,principal_id,generation_id,generation_role,request_id,operation,payload_sha256,receipt) VALUES($1,$2,$3,'owner',$4,'invite',$5,'{}'::jsonb)",[household,targetUser,ownerM,randomUUID(),'0'.repeat(64)]),{code:'23503'});
    assert.deepEqual(await schema(),personal);assert.deepEqual(await migrate(pool),[]);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.users')).rows[0].count,0);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.transactions')).rows[0].count,0);
  }finally{await pool.end();}
});
