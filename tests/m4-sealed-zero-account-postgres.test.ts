import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { localDatabaseUrl } from '../server/config.ts';
import { database,inTransaction } from '../server/db.ts';
import { migrate } from '../server/migrate.ts';
import { readPersonalCurrencyJson } from '../server/m4/personal-currency-export.ts';
import { foreignCurrencyTransferRecords } from '../server/m4/foreign-currency-transfers.ts';
import { createZeroOpeningFixtureAccount } from './fixtures/sealed-zero-account-writer.ts';

test('disposable trusted zero-opening account writer runs exact export admission on the same transaction',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.GITHUB_REF_TYPE,'branch');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m4-zero-opening-sealed-writer-qualification');assert.equal(process.env.EXPENSEER_CI_ZERO_WRITER,'1');
  assert.equal(process.env.DATABASE_URL,undefined);assert.equal(process.platform,'linux');assert.notEqual(process.getuid?.(),0);
  const ownerUrl=localDatabaseUrl(process.env.TEST_DATABASE_URL,'expenseer_test'),target=new URL(ownerUrl);
  assert.equal(target.hostname,'127.0.0.1');assert.equal(target.port,'55432');assert.equal(target.username,'expenseer_test');assert.match(target.password,/^[A-F0-9]{48}$/);
  const definitions=[
    ['expenseer_fx_broker_test',process.env.EXPENSEER_CI_BROKER_PASSWORD],
    ['expenseer_fx_writer_test',process.env.EXPENSEER_CI_WRITER_PASSWORD],
    ['expenseer_fx_runtime_test',process.env.EXPENSEER_CI_RUNTIME_PASSWORD],
  ] as const;
  const secrets=[target.password,...definitions.map(row=>row[1])];
  for(const secret of secrets)assert.ok(secret&&/^[A-F0-9]{48}$/.test(secret));
  assert.equal(new Set(secrets).size,4);
  const poolFor=(name:string,password:string|undefined)=>{
    assert.ok(password);const address=new URL(ownerUrl);address.username=name;address.password=password;return database(address.href);
  };
  const owner=database(ownerUrl),broker=poolFor(...definitions[0]),writer=poolFor(...definitions[1]),runtime=poolFor(...definitions[2]);
  const identity=async(pool:Pool,role:string)=>{
    const r=await pool.query(`SELECT 1 FROM pg_roles WHERE rolname=current_user AND current_user=$1 AND current_user=session_user
      AND current_database()='expenseer_test' AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432
      AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication
      AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid)
      AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')`,[role]);assert.equal(r.rowCount,1);
  };
  const id=(n:number)=>'63000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const scopes=Array.from({length:6},(_,i)=>({workspaceId:id(i+1),userId:id(100+i)}));
  const [v2,v3,blockedV2,blockedV3,unpermitted,v2Only]=scopes;
  type Scope=typeof v2;
  const c2='personal-currency-v2',c3='personal-currency-v3',audience='zero-account-fixture-v1';
  const request=(scope:Scope,name:string,currency:string,contract:string)=>({workspaceId:scope.workspaceId,key:randomUUID(),name,currency,contract,audience});
  type Request=ReturnType<typeof request>;
  const issueSql='SELECT expenseer_zero_account_fixture.issue($1,$2,$3,$4,$5,$6,$7,$8) AS proof';
  const beginSql='SELECT expenseer_zero_account_fixture.begin_account($1,$2,$3,$4,$5,$6,$7) AS result';
  const issueArgs=(scope:Scope,r:Request)=>[r.workspaceId,scope.userId,r.key,r.name,r.currency,r.contract,r.audience,60];
  const beginArgs=(proof:string,r:Request)=>[proof,r.workspaceId,r.key,r.name,r.currency,r.contract,r.audience];
  const issue=async(scope:Scope,r:Request)=>{
    const {rows}=await broker.query<{proof:string}>(issueSql,issueArgs(scope,r));assert.equal(rows.length,1);assert.match(rows[0].proof,/^[a-f0-9-]{72}$/);return rows[0].proof;
  };
  const create=(proof:string,r:Request)=>createZeroOpeningFixtureAccount(writer,proof,r);
  const denied={code:'42501'},mismatch={code:'23505'},unfinished={code:'23514'};
  const counts=async(scope?:Scope)=>{
    const {rows}=await owner.query<{accounts:number;attempts:number;receipts:number}>(`SELECT
      (SELECT count(*)::int FROM public.foreign_currency_accounts WHERE ($1::uuid IS NULL OR workspace_id=$1)) AS accounts,
      (SELECT count(*)::int FROM expenseer_zero_account_fixture.attempts WHERE ($1::uuid IS NULL OR workspace_id=$1)) AS attempts,
      (SELECT count(*)::int FROM expenseer_zero_account_fixture.receipts WHERE ($1::uuid IS NULL OR workspace_id=$1)) AS receipts`,[scope?.workspaceId??null]);return rows[0];
  };
  const empty={accounts:0,attempts:0,receipts:0};
  const setActive=(scope:Scope,active:boolean)=>broker.query('SELECT expenseer_zero_account_fixture.set_active($1,$2,$3)',[scope.workspaceId,scope.userId,active]);
  const lockedEdit=async(scope:Scope,sql:string,args:unknown[])=>inTransaction(owner,async client=>{
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:workspace-mutation:v1:'||($1::uuid)::text,0))",[scope.workspaceId]);
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:foreign-currency-account:v1:'||($1::uuid)::text,0))",[scope.workspaceId]);
    await client.query(sql,args);
  });
  try{
    await identity(owner,'expenseer_test');
    for(const [pool,role] of [[broker,definitions[0][0]],[writer,definitions[1][0]],[runtime,definitions[2][0]]] as const)await identity(pool,role);
    assert.equal((await migrate(owner)).length,12);
    for(const filename of ['013_foreign_currency_accounts.up.sql','014_foreign_currency_transfers.up.sql']){
      const ddl=await readFile(new URL('../server/m4/release/'+filename,import.meta.url),'utf8');
      await inTransaction(owner,async client=>{await client.query(ddl);});
    }
    // Existing public table/column and constraint semantics remain unchanged.
    // Only explicit disposable SELECT RLS policies are added by the fixture.
    const metadata=async()=>(await owner.query(`SELECT c.relname,x.conname,pg_get_constraintdef(x.oid) AS definition FROM pg_constraint x
      JOIN pg_class c ON c.oid=x.conrelid WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname,x.conname`)).rows;
    const original=await metadata();
    const ddl=await readFile(new URL('../server/m4/sealed-zero-account-fixture.sql',import.meta.url),'utf8');
    await inTransaction(owner,async client=>{await client.query(ddl);});
    await inTransaction(owner,async client=>{
      for(let i=0;i<scopes.length;i++){
        const s=scopes[i];
        await client.query("INSERT INTO public.users(id,email,name,password_hash,verified_at) VALUES($1,$2,'Fictional zero writer','not-a-login-secret',now())",[s.userId,'sealed-zero-fixture-'+i+'@example.test']);
        await client.query("INSERT INTO public.workspaces(id,name) VALUES($1,'Fictional workspace')",[s.workspaceId]);
        await client.query("INSERT INTO public.memberships(workspace_id,user_id,role) VALUES($1,$2,'owner')",[s.workspaceId,s.userId]);
        await client.query("INSERT INTO public.subscriptions(workspace_id,plan_code,status) VALUES($1,'free','active')",[s.workspaceId]);
        await client.query('INSERT INTO expenseer_zero_account_fixture.authority(workspace_id,principal_id) VALUES($1,$2)',[s.workspaceId,s.userId]);
        if(s!==unpermitted){
          await client.query("INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v2')",[s.workspaceId,s.userId]);
          if(s===v3||s===blockedV3)await client.query("INSERT INTO public.foreign_currency_transfer_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v3')",[s.workspaceId,s.userId]);
        }
        // Actual legacy category-only metadata exceeds the existing export
        // bound in exactly two isolated owners. No INR/FX transaction rows.
        const total=s===blockedV2||s===blockedV3?1001:1;
        await client.query(`INSERT INTO public.categories(workspace_id,id,name,kind)
          SELECT $1,gen_random_uuid(),'Fixture category '||n,'expense' FROM generate_series(1,$2::integer) n`,[s.workspaceId,total]);
      }
    });
    for(const [pool,role] of [[broker,definitions[0][0]],[writer,definitions[1][0]],[runtime,definitions[2][0]]] as const){
      // Separate roles have no actual direct write/grant/admin capability.
      const grants=await owner.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind IN ('r','v')
        AND (EXISTS(SELECT 1 FROM unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) x(p)
          WHERE has_table_privilege($1,c.oid,x.p))
          OR EXISTS(SELECT 1 FROM pg_attribute a CROSS JOIN unnest(ARRAY['INSERT','UPDATE','REFERENCES']) x(p)
            WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND has_column_privilege($1,c.oid,a.attnum,x.p)))`,[role]);
      assert.equal(grants.rowCount,0);
      await assert.rejects(pool.query("UPDATE public.foreign_currency_release_permits SET export_contract=export_contract"),denied);
      await assert.rejects(pool.query("INSERT INTO public.foreign_currency_accounts(id) VALUES($1)",[randomUUID()]),denied);
      await assert.rejects(pool.query("INSERT INTO public.foreign_currency_transfer_records(id) VALUES($1)",[randomUUID()]),denied);
      await assert.rejects(pool.query("INSERT INTO public.accounts(id) VALUES($1)",[randomUUID()]),denied);
      await assert.rejects(pool.query("INSERT INTO public.transactions(id) VALUES($1)",[randomUUID()]),denied);
      await assert.rejects(pool.query("INSERT INTO public.idempotency_keys(key) VALUES($1)",[randomUUID()]),denied);
      await assert.rejects(pool.query('SELECT * FROM expenseer_zero_account_fixture.proofs'),denied);
      await assert.rejects(pool.query('SELECT password_hash FROM public.users'),denied);
      await assert.rejects(pool.query('CREATE TEMP TABLE forged_context(id integer)'),denied);
      await assert.rejects(pool.query('CREATE TABLE public.forged_context(id integer)'),denied);
    }
    await assert.rejects(runtime.query('SET ROLE expenseer_fx_writer_test'),denied);
    await assert.rejects(writer.query('SELECT 1 FROM public.foreign_currency_release_permits FOR SHARE'),denied);
    assert.equal((await writer.query('SELECT count(id)::int AS count FROM public.users')).rows[0].count,0);
    assert.equal((await writer.query('SELECT count(id)::int AS count FROM public.categories')).rows[0].count,0);
    const noPermit=request(unpermitted,'fixture-denied','USD',c2),noV3=request(v2Only,'fixture-denied-v3','USD',c3);
    await assert.rejects(issue(unpermitted,noPermit),denied);await assert.rejects(issue(v2Only,noV3),denied);
    const first=request(v2,'fixture-first-zero','USD',c2),firstProof=await issue(v2,first);
    await assert.rejects(runtime.query(issueSql,issueArgs(v2,first)),denied);
    await assert.rejects(writer.query(issueSql,issueArgs(v2,first)),denied);
    await assert.rejects(runtime.query(beginSql,beginArgs(firstProof,first)),denied);
    await assert.rejects(broker.query(beginSql,beginArgs(firstProof,first)),denied);
    await assert.rejects(create(firstProof,{...first,workspaceId:v3.workspaceId}),denied);
    await assert.rejects(create(firstProof,{...first,name:'fixture-other'}),denied);
    await assert.rejects(create(firstProof,{...first,key:randomUUID()}),denied);
    await assert.rejects(create(firstProof,{...first,contract:c3}),denied);
    assert.deepEqual(await counts(),empty);
    // Omitting finalization is fail-closed even with authorized proof. An
    // implicit commit after begin rolls back candidate and attempt atomically.
    await assert.rejects(writer.query(beginSql,beginArgs(firstProof,first)),unfinished);
    assert.deepEqual(await counts(),empty);
    await assert.rejects(writer.query('SELECT expenseer_zero_account_fixture.finalize_account($1)',[first.key]),denied);
    // Actual V3 first: exact existing V3 admission sees zero-opening candidate
    // and returns separate projection without any transfer data.
    const second=request(v3,'fixture-v3-zero','JPY',c3),secondProof=await issue(v3,second);
    const v3Receipt=await create(secondProof,second);assert.equal(v3Receipt.openingMinor,'0');assert.equal(v3Receipt.minorDigits,0);
    assert.deepEqual(await counts(v3),{accounts:1,attempts:1,receipts:1});
    const v3Document=JSON.parse(await foreignCurrencyTransferRecords(owner,{enabled:true,exportContract:c3}).exportJson(v3));
    assert.deepEqual(v3Document.foreignOpeningAccounts,[v3Receipt]);assert.deepEqual(v3Document.foreignTransferRecords,[]);
    assert.equal(v3Document.foreignAccountProjections.length,1);assert.equal(v3Document.foreignAccountProjections[0].projectedMinor,'0');
    // RLS context is transaction-bound and actor-derived. Actual distinct
    // workspace data exists but cannot be selected within the pending scope.
    const scopeClient=await writer.connect();
    try{
      await scopeClient.query('BEGIN');
      await scopeClient.query(beginSql,beginArgs(firstProof,first));
      assert.deepEqual((await scopeClient.query('SELECT id FROM public.foreign_currency_accounts')).rows,[{id:first.key}]);
      assert.equal((await scopeClient.query('SELECT count(id)::int AS count FROM public.foreign_currency_accounts WHERE workspace_id=$1',[v3.workspaceId])).rows[0].count,0);
      assert.deepEqual((await scopeClient.query('SELECT id FROM public.users')).rows,[{id:v2.userId}]);
      assert.equal((await scopeClient.query('SELECT count(id)::int AS count FROM public.categories')).rows[0].count,1);
      await scopeClient.query("SELECT set_config('app.workspace',$1,false)",[v3.workspaceId]);
      assert.equal((await scopeClient.query('SELECT count(id)::int AS count FROM public.categories WHERE workspace_id=$1',[v3.workspaceId])).rows[0].count,0);
      await scopeClient.query('ROLLBACK');
      assert.equal((await scopeClient.query('SELECT count(id)::int AS count FROM public.foreign_currency_accounts')).rows[0].count,0);
    }finally{await scopeClient.query('ROLLBACK').catch(()=>undefined);scopeClient.release();}
    assert.deepEqual(await counts(v2),empty);
    // Actual V2 same-client admission + serialized exact duplicate key replay.
    const [receipt,replayed]=await Promise.all([create(firstProof,first),create(firstProof,first)]);
    assert.deepEqual(receipt,replayed);assert.equal(receipt.openingMinor,'0');assert.equal(receipt.minorDigits,2);
    assert.deepEqual(await counts(v2),{accounts:1,attempts:1,receipts:1});
    const v2Document=JSON.parse(await readPersonalCurrencyJson(owner,v2,{enabled:true,exportContract:c2}));
    assert.deepEqual(v2Document.foreignOpeningAccounts,[receipt]);assert.equal(v2Document.inrLedger.categories.length,1);
    const changed={...first,name:'fixture-mismatch'};
    await assert.rejects(create(await issue(v2,changed),changed),mismatch);
    // Actual existing TypeScript bounded export admission fails for each
    // contract with an over-bound synthetic INR catalogue, rolling back the
    // candidate, context and receipt rather than merely denying response.
    for(const [scope,contract] of [[blockedV2,c2],[blockedV3,c3]] as const){
      const item=request(scope,'fixture-overbound','KWD',contract),proof=await issue(scope,item);
      await assert.rejects(create(proof,item),{code:contract===c2?'currency_export_unavailable':'currency_v3_export_unavailable'});
      assert.deepEqual(await counts(scope),empty);
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.categories WHERE workspace_id=$1',[scope.workspaceId])).rows[0].count,1001);
    }
    // Replays recheck live independent authority; new generation may not
    // resurrect a receipt belonging to a revoked generation.
    await setActive(v2,false);await assert.rejects(create(firstProof,first),denied);await setActive(v2,true);
    await assert.rejects(create(firstProof,first),denied);await assert.rejects(create(await issue(v2,first),first),denied);
    assert.deepEqual(await counts(v2),{accounts:1,attempts:1,receipts:1});
    const following=request(v3,'fixture-v3-revoked','EUR',c3),followingProof=await issue(v3,following);
    await lockedEdit(v3,'DELETE FROM public.foreign_currency_transfer_release_permits WHERE workspace_id=$1',[v3.workspaceId]);
    await assert.rejects(create(followingProof,following),denied);await assert.rejects(create(secondProof,second),denied);
    assert.deepEqual(await counts(v3),{accounts:1,attempts:1,receipts:1});
    assert.deepEqual(await counts(),{accounts:2,attempts:2,receipts:2});
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM expenseer_zero_account_fixture.attempts WHERE NOT complete')).rows[0].count,0);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.foreign_currency_accounts WHERE opening_minor<>0 OR kind<>\'savings\'')).rows[0].count,0);
    assert.equal((await writer.query('SELECT count(id)::int AS count FROM public.foreign_currency_accounts')).rows[0].count,0);
    assert.deepEqual(await metadata(),original);assert.deepEqual(await migrate(owner),[]);
    for(const table of ['foreign_currency_transfer_records','accounts','transactions','ledger_entries','idempotency_keys','sessions','local_auth_tokens']){
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.'+table)).rows[0].count,0);
    }
  }finally{await Promise.all([owner.end(),broker.end(),writer.end(),runtime.end()]);}
});
