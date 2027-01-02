import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID,createHash } from 'node:crypto';
import test from 'node:test';
import type { Pool } from 'pg';
import { localDatabaseUrl } from '../server/config.ts';
import { database,inTransaction } from '../server/db.ts';
import { migrate } from '../server/migrate.ts';
import { foreignCurrencyTransferRecords } from '../server/m4/foreign-currency-transfers.ts';
import { createFixedFixtureCategory } from './fixtures/sealed-legacy-category-writer.ts';

test('disposable sealed legacy category runs exact current admission on the same transaction',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.GITHUB_REF_TYPE,'branch');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m4-sealed-legacy-category-qualification');assert.equal(process.env.EXPENSEER_CI_LEGACY_CATEGORY,'1');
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


  const id=(n:number)=>'65000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const scopes=Array.from({length:4},(_,i)=>({workspaceId:id(i+1),userId:id(100+i),sourceId:id(200+i),targetId:id(300+i)}));
  const [good,blocked,foreign,noV3]=scopes;
  type Scope=typeof good;
  const c3='personal-currency-v3',audience='legacy-category-fixture-v1';
  const request=(s:Scope)=>({workspaceId:s.workspaceId,key:randomUUID(),name:'fixture-added-category',audience});
  type Request=ReturnType<typeof request>;
  const issueSql='SELECT expenseer_legacy_category_fixture.issue($1,$2,$3,$4,$5,$6) AS proof';
  const beginSql='SELECT expenseer_legacy_category_fixture.begin_category($1,$2,$3,$4,$5) AS result';
  const issueArgs=(s:Scope,r:Request)=>[r.workspaceId,s.userId,r.key,r.name,r.audience,60];
  const beginArgs=(proof:string,r:Request)=>[proof,r.workspaceId,r.key,r.name,r.audience];
  const issue=async(s:Scope,r:Request)=>{
    const {rows}=await broker.query<{proof:string}>(issueSql,issueArgs(s,r));assert.equal(rows.length,1);assert.match(rows[0].proof,/^[a-f0-9-]{72}$/);return rows[0].proof;
  };
  const create=(proof:string,r:Request)=>createFixedFixtureCategory(writer,proof,r);
  const denied={code:'42501'},unfinished={code:'23514'};
  const counts=async(s?:Scope)=>{
    const {rows}=await owner.query<{categories:number;attempts:number;receipts:number}>('SELECT '+
      "(SELECT count(*)::int FROM public.categories WHERE ($1::uuid IS NULL OR workspace_id=$1) AND name='fixture-added-category') AS categories,"+
      '(SELECT count(*)::int FROM expenseer_legacy_category_fixture.attempts WHERE ($1::uuid IS NULL OR workspace_id=$1)) AS attempts,'+
      "(SELECT count(*)::int FROM public.idempotency_keys WHERE ($1::uuid IS NULL OR workspace_id=$1) AND operation='fixture-sealed-category-create') AS receipts",[s?.workspaceId??null]);return rows[0];
  };
  const empty={categories:0,attempts:0,receipts:0},one={categories:1,attempts:1,receipts:1};
  const setActive=(s:Scope,active:boolean)=>broker.query('SELECT expenseer_legacy_category_fixture.set_active($1,$2,$3)',[s.workspaceId,s.userId,active]);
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
    const ddl=await readFile(new URL('../server/m4/sealed-legacy-category-fixture.sql',import.meta.url),'utf8');
    await inTransaction(owner,async client=>{await client.query(ddl);});
    await inTransaction(owner,async client=>{
      for(let i=0;i<scopes.length;i++){
        const s=scopes[i];
        await client.query("INSERT INTO public.users(id,email,name,password_hash,verified_at) VALUES($1,$2,'Fictional legacy metadata writer','not-a-login-secret',now())",[s.userId,'sealed-legacy-category-fixture-'+i+'@example.test']);
        await client.query("INSERT INTO public.workspaces(id,name) VALUES($1,'Fictional workspace')",[s.workspaceId]);
        await client.query("INSERT INTO public.memberships(workspace_id,user_id,role) VALUES($1,$2,'owner')",[s.workspaceId,s.userId]);
        await client.query("INSERT INTO public.subscriptions(workspace_id,plan_code,status) VALUES($1,'free','active')",[s.workspaceId]);
        await client.query('INSERT INTO expenseer_legacy_category_fixture.authority(workspace_id,principal_id) VALUES($1,$2)',[s.workspaceId,s.userId]);

        await client.query("INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v2')",[s.workspaceId,s.userId]);
        if(s!==noV3)await client.query("INSERT INTO public.foreign_currency_transfer_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v3')",[s.workspaceId,s.userId]);
        await client.query("INSERT INTO public.foreign_currency_accounts(workspace_id,owner_user_id,id,name,kind,currency_code,minor_digits,opening_minor) VALUES($1,$2,$3,'fixture-usd','savings','USD',2,0),($1,$2,$4,'fixture-jpy','savings','JPY',0,0)",[s.workspaceId,s.userId,s.sourceId,s.targetId]);

        if(s!==noV3)await client.query("INSERT INTO public.foreign_currency_transfer_records(workspace_id,owner_user_id,id,source_id,target_id,source_currency,target_currency,source_digits,target_digits,debit_minor,credit_minor,rate_target_per_source,rounded,occurred_at) VALUES($1,$2,$3,$4,$5,'USD','JPY',2,0,-123,185,'150',true,'2026-01-01T00:00:00Z')",[s.workspaceId,s.userId,id(400+i),s.sourceId,s.targetId]);
        await client.query("INSERT INTO public.categories(workspace_id,id,name,kind) SELECT $1,gen_random_uuid(),'Fixture category '||n,'expense' FROM generate_series(1,$2::integer) n",[s.workspaceId,s===blocked?1000:1]);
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
      await assert.rejects(pool.query('INSERT INTO public.categories(id) VALUES($1)',[randomUUID()]),denied);
      await assert.rejects(pool.query('UPDATE public.idempotency_keys SET response=NULL'),denied);
      await assert.rejects(pool.query('SELECT * FROM expenseer_legacy_category_fixture.proofs'),denied);
      await assert.rejects(pool.query('SELECT password_hash FROM public.users'),denied);
      await assert.rejects(pool.query('CREATE TEMP TABLE forged_context(id integer)'),denied);
      await assert.rejects(pool.query('CREATE TABLE public.forged_context(id integer)'),denied);
    }
    await assert.rejects(runtime.query('SET ROLE expenseer_fx_writer_test'),denied);
    await assert.rejects(writer.query('SELECT 1 FROM public.foreign_currency_release_permits FOR SHARE'),denied);
    assert.equal((await writer.query('SELECT count(id)::int AS count FROM public.users')).rows[0].count,0);
    assert.equal((await writer.query('SELECT count(id)::int AS count FROM public.categories')).rows[0].count,0);


    const v3=foreignCurrencyTransferRecords(owner,{enabled:true,exportContract:c3});
    const scope=(s:Scope)=>({workspaceId:s.workspaceId,userId:s.userId});
    const before=JSON.parse(await v3.exportJson(scope(good)));
    const boundBefore=await v3.exportJson(scope(blocked));
    assert.equal(JSON.parse(boundBefore).inrLedger.categories.length,1000);
    const otherBefore=await v3.exportJson(scope(foreign));
    const item=request(good),proof=await issue(good,item);
    await assert.rejects(issue(noV3,request(noV3)),denied);
    await assert.rejects(issue(good,{...item,name:'fixture-other-category'}),denied);
    await assert.rejects(runtime.query(issueSql,issueArgs(good,item)),denied);
    await assert.rejects(writer.query(issueSql,issueArgs(good,item)),denied);
    await assert.rejects(runtime.query(beginSql,beginArgs(proof,item)),denied);
    await assert.rejects(broker.query(beginSql,beginArgs(proof,item)),denied);
    await assert.rejects(create(proof,{...item,workspaceId:foreign.workspaceId}),denied);
    await assert.rejects(create(proof,{...item,key:randomUUID()}),denied);
    await assert.rejects(writer.query(beginSql,beginArgs(proof,{...item,name:'fixture-other-category'})),denied);
    assert.deepEqual(await counts(),empty);
    await assert.rejects(writer.query(beginSql,beginArgs(proof,item)),unfinished);
    assert.deepEqual(await counts(),empty);
    await assert.rejects(writer.query('SELECT expenseer_legacy_category_fixture.finalize_category($1)',[item.key]),denied);
    const scopeClient=await writer.connect();
    try{
      await scopeClient.query('BEGIN');
      await scopeClient.query(beginSql,beginArgs(proof,item));
      assert.equal((await scopeClient.query('SELECT count(id)::int AS count FROM public.categories')).rows[0].count,2);
      assert.equal((await scopeClient.query('SELECT count(id)::int AS count FROM public.categories WHERE workspace_id=$1',[foreign.workspaceId])).rows[0].count,0);
      assert.equal((await scopeClient.query('SELECT count(workspace_id)::int AS count FROM public.foreign_currency_transfer_release_permits')).rows[0].count,1);
      await scopeClient.query("SELECT set_config('app.workspace',$1,false)",[foreign.workspaceId]);
      assert.equal((await scopeClient.query('SELECT count(id)::int AS count FROM public.categories WHERE workspace_id=$1',[foreign.workspaceId])).rows[0].count,0);
      await scopeClient.query('ROLLBACK');
    }finally{await scopeClient.query('ROLLBACK').catch(()=>undefined);scopeClient.release();}
    assert.deepEqual(await counts(),empty);
    const [receipt,replayed]=await Promise.all([create(proof,item),create(proof,item)]);
    assert.deepEqual(replayed,receipt);assert.deepEqual(receipt,{id:item.key,name:item.name,kind:'expense',archivedAt:null,version:1});
    assert.deepEqual(await counts(good),one);
    const stored=(await owner.query("SELECT request_hash,response FROM public.idempotency_keys WHERE workspace_id=$1 AND user_id=$2 AND key=$3 AND operation='fixture-sealed-category-create'",[good.workspaceId,good.userId,item.key])).rows;
    assert.deepEqual(stored,[{request_hash:createHash('sha256').update(JSON.stringify({name:item.name,kind:'expense'})).digest('hex'),response:receipt}]);
    const after=JSON.parse(await v3.exportJson(scope(good)));
    assert.deepEqual(after.inrLedger.categories.find((c:{id:string})=>c.id===item.key),receipt);
    assert.equal(after.inrLedger.categories.length,before.inrLedger.categories.length+1);
    assert.deepEqual(after.foreignOpeningAccounts,before.foreignOpeningAccounts);
    assert.deepEqual(after.foreignTransferRecords,before.foreignTransferRecords);
    assert.deepEqual(after.foreignAccountProjections,before.foreignAccountProjections);
    assert.deepEqual(after.inrLedger.transactions,before.inrLedger.transactions);
    assert.equal(await v3.exportJson(scope(foreign)),otherBefore);
    const over=request(blocked),overProof=await issue(blocked,over);
    await assert.rejects(create(overProof,over),{code:'currency_export_admission_unavailable'});
    assert.deepEqual(await counts(blocked),empty);
    assert.equal(await v3.exportJson(scope(blocked)),boundBefore);
    await setActive(good,false);await assert.rejects(create(proof,item),denied);
    await setActive(good,true);await assert.rejects(create(proof,item),denied);
    await assert.rejects(create(await issue(good,item),item),denied);
    assert.deepEqual(await counts(),one);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM expenseer_legacy_category_fixture.attempts WHERE NOT complete')).rows[0].count,0);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.idempotency_keys WHERE response IS NULL')).rows[0].count,0);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.foreign_currency_transfer_records')).rows[0].count,3);
    assert.equal((await writer.query('SELECT count(id)::int AS count FROM public.categories')).rows[0].count,0);
    assert.deepEqual(await metadata(),original);assert.deepEqual(await migrate(owner),[]);
    for(const table of ['accounts','transactions','ledger_entries','sessions','local_auth_tokens']){
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.'+table)).rows[0].count,0);
    }
  }finally{await Promise.all([owner.end(),broker.end(),writer.end(),runtime.end()]);}
});
