import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { localDatabaseUrl } from '../server/config.ts';
import { database,inTransaction } from '../server/db.ts';
import { migrate } from '../server/migrate.ts';
import { readHouseholdFixtureDecision } from '../server/m5/household-access-fixture.ts';

test('disposable household storage keeps personal schema and membership generations separate',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.GITHUB_REF_TYPE,'branch');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m5-household-storage-qualification');assert.equal(process.env.EXPENSEER_CI_M5_HOUSEHOLD_STORAGE,'1');
  const url=localDatabaseUrl(process.env.TEST_DATABASE_URL,'expenseer_test'),target=new URL(url);
  assert.equal(target.hostname,'127.0.0.1');assert.equal(target.port,'55432');assert.equal(target.username,'expenseer_test');assert.match(target.password,/^[A-F0-9]{48}$/);
  const pool=database(url);
  const id=(n:number)=>'30000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const household=id(1),otherHousehold=id(2),personal=id(3),owner=id(10),member=id(11),viewer=id(12),revoked=id(13),foreignOwner=id(14);
  const ownerM=id(20),memberM=id(21),viewerM=id(22),revokedM=id(23),foreignM=id(24),rejoinOne=id(25),rejoinTwo=id(26);
  const account=id(30),accountTwo=id(31),foreignAccount=id(32),invite=id(40),asOf='2026-01-02T00:00:00.000Z';
  const scope=(userId:string,householdId=household)=>({syntheticOnly:true,verified:true,householdId,userId,asOf});
  const decide=(userId:string,action:unknown,householdId=household)=>readHouseholdFixtureDecision(pool,scope(userId,householdId),action);
  const read=(accountId:string)=>({kind:'read-account',accountId});
  try{
    assert.equal((await migrate(pool)).length,12);
    // Actual personal schema remains unchanged; only metadata and synthetic
    // personal workspace IDs are queried, not actual users or credential data.
    const personalMetadata=async()=>({
      columns:(await pool.query(`SELECT c.relname,a.attname,pg_catalog.format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull
        FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
        WHERE n.nspname='public' AND c.relkind IN ('r','v') AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum`)).rows,
      constraints:(await pool.query(`SELECT c.relname,x.conname,pg_catalog.pg_get_constraintdef(x.oid) AS definition FROM pg_catalog.pg_constraint x JOIN pg_catalog.pg_class c ON c.oid=x.conrelid
        WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname,x.conname`)).rows,
    });
    const original=await personalMetadata();
    await pool.query("INSERT INTO public.workspaces(id,name) VALUES($1,'Fictional private workspace')",[personal]);
    const config=process.env.EXPENSEER_CI_M5_HOUSEHOLD_STORAGE;delete process.env.EXPENSEER_CI_M5_HOUSEHOLD_STORAGE;
    try{assert.throws(()=>decide(owner,read(account)),/Disposable household qualification required/);}finally{process.env.EXPENSEER_CI_M5_HOUSEHOLD_STORAGE=config;}
    const ddl=await readFile(new URL('../server/m5/household-access-fixture.sql',import.meta.url),'utf8');
    await inTransaction(pool,async c=>{await c.query(ddl);});
    assert.deepEqual(await migrate(pool),[]);assert.deepEqual(await personalMetadata(),original);
    await assert.rejects(inTransaction(pool,async c=>{await c.query('INSERT INTO expenseer_household_fixture.households(id,owner_membership_id) VALUES($1,$2)',[id(99),id(100)]);}),{code:'23503'});
    await inTransaction(pool,async c=>{
      await c.query('INSERT INTO expenseer_household_fixture.households(id,owner_membership_id) VALUES($1,$2),($3,$4)',[household,ownerM,otherHousehold,foreignM]);
      await c.query(`INSERT INTO expenseer_household_fixture.memberships(household_id,membership_id,principal_id,role,status) VALUES
        ($1,$2,$3,'owner','active'),($1,$4,$5,'member','active'),($1,$6,$7,'viewer','active'),($1,$8,$9,'member','revoked'),($10,$11,$12,'owner','active')`,
      [household,ownerM,owner,memberM,member,viewerM,viewer,revokedM,revoked,otherHousehold,foreignM,foreignOwner]);
      await c.query('INSERT INTO expenseer_household_fixture.accounts(household_id,account_id) VALUES($1,$2),($1,$3),($4,$5)',[household,account,accountTwo,otherHousehold,foreignAccount]);
      await c.query(`INSERT INTO expenseer_household_fixture.grants(household_id,membership_id,member_role,account_id,status)
        VALUES($1,$2,'member',$3,'active'),($1,$4,'viewer',$3,'active'),($1,$5,'member',$3,'active')`,[household,memberM,account,viewerM,revokedM]);
      await c.query(`INSERT INTO expenseer_household_fixture.invitations(household_id,invitation_id,created_by_membership_id,target_principal_id,role,status,created_at,expires_at)
        VALUES($1,$2,$3,$4,'member','pending','2026-01-01T00:00:00Z','2026-01-03T00:00:00Z')`,[household,invite,ownerM,revoked]);
    });
    for(const [principal,accountId,expected] of [[owner,account,true],[owner,accountTwo,true],[member,account,true],[member,accountTwo,false],[viewer,account,true],[revoked,account,false],[foreignOwner,account,false],[owner,personal,false],[owner,foreignAccount,false]] as const)
      assert.equal(await decide(principal,read(accountId)),expected);
    assert.equal(await decide(owner,read(account),otherHousehold),false);assert.equal(await decide(foreignOwner,read(foreignAccount),otherHousehold),true);
    const accept={kind:'accept-invitation',invitationId:invite};
    assert.equal(await decide(revoked,accept),true);assert.equal(await decide(member,accept),false);
    assert.equal(await readHouseholdFixtureDecision(pool,{...scope(revoked),asOf:'2026-01-03T00:00:00.000Z'},accept),false);
    assert.equal(await decide(owner,{kind:'record-shared-expense',accountId:account}),false);
    assert.equal(await decide(owner,{kind:'record-settlement'}),false);
    await assert.rejects(pool.query("INSERT INTO expenseer_household_fixture.grants(household_id,membership_id,member_role,account_id,status) VALUES($1,$2,'member',$3,'active')",[household,foreignM,account]),{code:'23503'});
    await assert.rejects(pool.query("INSERT INTO expenseer_household_fixture.grants(household_id,membership_id,member_role,account_id,status) VALUES($1,$2,'member',$3,'active')",[household,memberM,foreignAccount]),{code:'23503'});
    await assert.rejects(pool.query("INSERT INTO expenseer_household_fixture.grants(household_id,membership_id,member_role,account_id,status) VALUES($1,$2,'owner',$3,'active')",[household,ownerM,account]),{code:'23514'});
    await assert.rejects(pool.query("UPDATE expenseer_household_fixture.memberships SET status='active' WHERE household_id=$1 AND membership_id=$2",[household,revokedM]),{code:'23514'});
    await assert.rejects(pool.query("UPDATE expenseer_household_fixture.memberships SET status='revoked' WHERE household_id=$1 AND membership_id=$2",[household,ownerM]),{code:'23503'});
    await assert.rejects(pool.query("INSERT INTO expenseer_household_fixture.memberships(household_id,membership_id,principal_id,role,status) VALUES($1,$2,$3,'owner','active')",[household,id(98),id(97)]),{code:'23505'});
    await assert.rejects(pool.query(`INSERT INTO expenseer_household_fixture.invitations(household_id,invitation_id,created_by_membership_id,target_principal_id,role,status,created_at,expires_at)
      VALUES($1,$2,$3,$4,'viewer','pending','2026-01-01T00:00:00Z','2026-01-03T00:00:00Z')`,[household,id(95),memberM,id(96)]),{code:'23503'});
    // Two synthetic fixture acceptance transactions compete; exactly one new
    // generation plus accepted evidence is committed. This is not a runtime
    // invitation endpoint and does not deliver anything.
    const acceptFixture=(generation:string)=>inTransaction(pool,async c=>{
      await c.query("INSERT INTO expenseer_household_fixture.memberships(household_id,membership_id,principal_id,role,status) VALUES($1,$2,$3,'member','active')",[household,generation,revoked]);
      const changed=await c.query("UPDATE expenseer_household_fixture.invitations SET status='accepted',accepted_membership_id=$3 WHERE household_id=$1 AND invitation_id=$2 AND status='pending'",[household,invite,generation]);
      assert.equal(changed.rowCount,1);return generation;
    });
    const competed=await Promise.allSettled([acceptFixture(rejoinOne),acceptFixture(rejoinTwo)]);
    const success=competed.filter(r=>r.status==='fulfilled'),failure=competed.filter(r=>r.status==='rejected');
    assert.equal(success.length,1);assert.equal(failure.length,1);
    assert.equal((failure[0].reason as {code:string}).code,'23505');
    const newM=success[0].value;
    assert.equal(await decide(revoked,accept),false);assert.equal(await decide(revoked,read(account)),false); // revoked generation's grant remains useless
    await pool.query("INSERT INTO expenseer_household_fixture.grants(household_id,membership_id,member_role,account_id,status) VALUES($1,$2,'member',$3,'active')",[household,newM,account]);
    assert.equal(await decide(revoked,read(account)),true);
    await pool.query("UPDATE expenseer_household_fixture.grants SET status='revoked' WHERE household_id=$1 AND membership_id=$2 AND account_id=$3",[household,newM,account]);
    assert.equal(await decide(revoked,read(account)),false);
    await pool.query("UPDATE expenseer_household_fixture.memberships SET status='revoked' WHERE household_id=$1 AND membership_id=$2",[household,memberM]);
    assert.equal(await decide(member,read(account)),false);assert.equal(await decide(viewer,read(account)),true);
    // A storage snapshot with overlapping invitations is explicitly unsupported
    // until a trusted serialized invitation writer exists; refuse rather than
    // silently grant anything. Only disposable synthetic metadata is inserted.
    await pool.query(`INSERT INTO expenseer_household_fixture.invitations(household_id,invitation_id,created_by_membership_id,target_principal_id,role,status,created_at,expires_at)
      VALUES($1,$2,$3,$4,'member','pending','2026-01-01T00:00:00Z','2026-01-03T00:00:00Z'),($1,$5,$3,$4,'member','pending','2026-01-01T00:00:00Z','2026-01-03T00:00:00Z')`,[household,id(90),ownerM,id(91),id(92)]);
    await assert.rejects(decide(owner,read(account)),/Synthetic household policy snapshot unavailable/);
    await pool.query('DELETE FROM expenseer_household_fixture.invitations WHERE household_id=$1 AND invitation_id IN ($2,$3)',[household,id(90),id(92)]);
    await pool.query("INSERT INTO public.workspaces(id,name) VALUES($1,'Fictional collision')",[household]);
    await assert.rejects(decide(owner,read(account)),/Synthetic household policy snapshot unavailable/);
    await pool.query('DELETE FROM public.workspaces WHERE id=$1',[household]);
    assert.equal(await decide(owner,read(account)),true);
    assert.deepEqual(await personalMetadata(),original);assert.deepEqual(await migrate(pool),[]);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.users')).rows[0].count,0);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.transactions')).rows[0].count,0);
  }finally{await pool.end();}
});
