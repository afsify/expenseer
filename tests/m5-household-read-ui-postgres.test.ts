import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { localDatabaseUrl } from '../server/config.ts';
import { database,inTransaction } from '../server/db.ts';
import { migrate } from '../server/migrate.ts';
import { withHouseholdBrowser } from './fixtures/household-browser.ts';
import { createHouseholdFixtureReadServer } from '../server/m5/household-read-fixture.ts';

test('disposable household React view enforces fresh generations and account grants',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.GITHUB_REF_TYPE,'branch');assert.equal(process.env.GITHUB_REF,'refs/heads/m5-household-read-ui-qualification');
  assert.equal(process.env.EXPENSEER_CI_M5_HOUSEHOLD_READ,'1');
  assert.equal(process.env.EXPENSEER_CI_M5_HOUSEHOLD_READ_UI,'1');
  const bundlePath=process.env.EXPENSEER_M5_UI_BUNDLE;
  assert.ok(bundlePath&&bundlePath.endsWith('/household-ui.js'));
  const bundle=await readFile(bundlePath);
  const url=localDatabaseUrl(process.env.TEST_DATABASE_URL,'expenseer_test'),target=new URL(url);
  assert.equal(target.hostname,'127.0.0.1');assert.equal(target.port,'55432');assert.equal(target.username,'expenseer_test');assert.match(target.password,/^[A-F0-9]{48}$/);
  const pool=database(url);
  const id=(n:number)=>'50000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const household=id(1),foreign=id(2),personal=id(3),owner=id(10),member=id(11),viewer=id(12),foreignOwner=id(13);
  const ownerM=id(20),memberM=id(21),viewerM=id(22),foreignM=id(23),rejoin=id(24);
  const account=id(30),accountTwo=id(31),foreignAccount=id(32);
  const actor=(userId:string,generationId:string,householdId=household)=>({householdId,userId,generationId});
  const list='/fixture/household/accounts',detail=(a:string)=>list+'/'+a;
  const acct=(accountId:string)=>({accountId,ledgerKind:'household'});
  const view=(householdId:string,accounts:unknown[],role='owner')=>({syntheticOnly:true,householdId,role,accounts});
  const metadata=async()=>(await pool.query(`SELECT c.relname,x.conname,pg_get_constraintdef(x.oid) AS definition FROM pg_constraint x
    JOIN pg_class c ON c.oid=x.conrelid WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname,x.conname`)).rows;
  let service:Awaited<ReturnType<typeof createHouseholdFixtureReadServer>>|undefined;
  try{
    assert.equal((await migrate(pool)).length,12);
    const original=await metadata();
    const config=process.env.EXPENSEER_CI_M5_HOUSEHOLD_READ;delete process.env.EXPENSEER_CI_M5_HOUSEHOLD_READ;
    try{await assert.rejects(createHouseholdFixtureReadServer(pool,[actor(owner,ownerM)]),/Disposable household qualification required/);}
    finally{process.env.EXPENSEER_CI_M5_HOUSEHOLD_READ=config;}
    const ddl=await readFile(new URL('../server/m5/household-access-fixture.sql',import.meta.url),'utf8');
    await inTransaction(pool,async c=>{
      await c.query(ddl);
      await c.query("INSERT INTO public.workspaces(id,name) VALUES($1,'Fictional private workspace')",[personal]);
      await c.query('INSERT INTO expenseer_household_fixture.households(id,owner_membership_id) VALUES($1,$2),($3,$4)',[household,ownerM,foreign,foreignM]);
      await c.query(`INSERT INTO expenseer_household_fixture.memberships(household_id,membership_id,principal_id,role,status) VALUES
       ($1,$2,$3,'owner','active'),($1,$4,$5,'member','active'),($1,$6,$7,'viewer','active'),($8,$9,$10,'owner','active')`,
       [household,ownerM,owner,memberM,member,viewerM,viewer,foreign,foreignM,foreignOwner]);
      await c.query('INSERT INTO expenseer_household_fixture.accounts(household_id,account_id) VALUES($1,$2),($1,$3),($4,$5)',[household,account,accountTwo,foreign,foreignAccount]);
      await c.query(`INSERT INTO expenseer_household_fixture.grants(household_id,membership_id,member_role,account_id,status)
       VALUES($1,$2,'member',$3,'active'),($1,$4,'viewer',$5,'active')`,[household,memberM,account,viewerM,accountTwo]);
    });
    const running=await createHouseholdFixtureReadServer(pool,[actor(owner,ownerM),actor(member,memberM),actor(viewer,viewerM),
      actor(foreignOwner,foreignM,foreign),actor(member,rejoin),actor(member,ownerM),actor(owner,ownerM,foreign)],bundle);
    service=running;
    const [ownerToken,memberToken,viewerToken,foreignToken,rejoinToken,wrongGeneration,wrongScope]=running.credentials;
    const get=async(token:string|undefined,path:string,status:number,body:unknown,method='GET')=>{
      const response=await fetch(running.base+path,{method,headers:token?{Authorization:'Bearer '+token,Connection:'close'}:{Connection:'close'}});
      assert.equal(response.status,status);assert.equal(response.headers.get('cache-control'),'no-store');
      assert.deepEqual(await response.json(),body);
    };
    const missing={error:'not_found'};
    await get(undefined,list,401,{error:'unauthorized'});await get('0'.repeat(64),list,401,{error:'unauthorized'});
    await get(ownerToken,list,200,view(household,[acct(account),acct(accountTwo)]));
    await get(memberToken,list,200,view(household,[acct(account)],'member'));
    await get(viewerToken,list,200,view(household,[acct(accountTwo)],'viewer'));
    await get(foreignToken,list,200,view(foreign,[acct(foreignAccount)]));
    await get(memberToken,detail(account),200,{syntheticOnly:true,householdId:household,role:'member',account:acct(account)});
    for(const token of [memberToken,viewerToken,ownerToken,foreignToken]){
      await get(token,detail(personal),404,missing);
      await get(token,list+'?householdId='+foreign,404,missing);
    }
    await get(memberToken,detail(accountTwo),404,missing);await get(viewerToken,detail(account),404,missing);
    await get(ownerToken,detail(foreignAccount),404,missing);await get(foreignToken,detail(account),404,missing);
    await get(wrongGeneration,list,404,missing);await get(wrongScope,list,404,missing);await get(rejoinToken,list,404,missing);
    await get(ownerToken,list,404,missing,'POST');

    const selector=(a:string)=>'button[data-account-id="'+a+'"]';
    await withHouseholdBrowser(running.base,async browser=>{
      const role='[data-testid="household-role"]',details='article[aria-label="Shared account details"]';
      await browser.open(ownerToken,household,false);
      await browser.expectText(role,'Household role: owner');await browser.expectText(selector(account),'Account '+account);await browser.expectText(selector(accountTwo),'Account '+accountTwo);
      await browser.expectAbsent(selector(foreignAccount));await browser.noOverflow();
      await browser.open(viewerToken,household,true);
      await browser.expectText(role,'Household role: viewer');await browser.expectText(selector(accountTwo),'Account '+accountTwo);await browser.expectAbsent(selector(account));await browser.noOverflow();
      await browser.open(memberToken,household,false);
      await browser.expectText(role,'Household role: member');await browser.expectText(selector(account),'Account '+account);await browser.expectAbsent(selector(accountTwo));
      await browser.click(selector(account));await browser.expectText(details+' dd',account);await browser.expectAbsent(selector(account));
      // Direct committed synthetic fixture setup only, never a runtime writer.
      await pool.query("UPDATE expenseer_household_fixture.grants SET status='revoked' WHERE household_id=$1 AND membership_id=$2",[household,memberM]);
      await browser.click('section > button');await browser.expectAbsent(details);await browser.expectText(role,'Household role: member');
      await browser.expectAbsent(selector(account));await browser.expectAbsent(selector(accountTwo));
      await browser.open(wrongGeneration,household,true);
      await browser.expectText('[role="alert"]','Shared account access unavailable. Refresh to check again.');
      await browser.expectAbsent(role);await browser.expectAbsent(details);await browser.expectAbsent(selector(account));await browser.noOverflow();
    });
    await get(memberToken,list,200,view(household,[],'member'));await get(memberToken,detail(account),404,missing);
    await inTransaction(pool,async c=>{
      await c.query("UPDATE expenseer_household_fixture.grants SET status='active' WHERE household_id=$1 AND membership_id=$2",[household,memberM]);
      await c.query("UPDATE expenseer_household_fixture.memberships SET status='revoked' WHERE household_id=$1 AND membership_id=$2",[household,memberM]);
      await c.query("INSERT INTO expenseer_household_fixture.memberships(household_id,membership_id,principal_id,role,status) VALUES($1,$2,$3,'member','active')",[household,rejoin,member]);
    });
    await get(memberToken,list,404,missing);await get(rejoinToken,list,200,view(household,[],'member'));
    await pool.query("INSERT INTO expenseer_household_fixture.grants(household_id,membership_id,member_role,account_id,status) VALUES($1,$2,'member',$3,'active')",[household,rejoin,accountTwo]);
    await get(memberToken,list,404,missing);await get(rejoinToken,list,200,view(household,[acct(accountTwo)],'member'));
    await get(rejoinToken,detail(account),404,missing);
    await withHouseholdBrowser(running.base,async browser=>{
      await browser.open(memberToken,household,true);await browser.expectText('[role="alert"]','Shared account access unavailable. Refresh to check again.');
      await browser.expectAbsent('[data-testid="household-role"]');
      await browser.open(rejoinToken,household,true);await browser.expectText('[data-testid="household-role"]','Household role: member');
      await browser.expectText('button[data-account-id="'+accountTwo+'"]','Account '+accountTwo);await browser.expectAbsent('button[data-account-id="'+account+'"]');await browser.noOverflow();
    });
    await pool.query("INSERT INTO public.workspaces(id,name) VALUES($1,'Fictional collision')",[household]);
    await get(ownerToken,list,503,{error:'fixture_unavailable'});
    await pool.query('DELETE FROM public.workspaces WHERE id=$1',[household]);
    await get(ownerToken,list,200,view(household,[acct(account),acct(accountTwo)]));
    assert.deepEqual(await metadata(),original);assert.deepEqual(await migrate(pool),[]);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.users')).rows[0].count,0);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.transactions')).rows[0].count,0);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.workspaces')).rows[0].count,1);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM expenseer_household_fixture.accounts')).rows[0].count,3);
  }finally{try{await service?.close();}finally{await pool.end();}}
});
