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
import { createFixedFixturePair } from './fixtures/sealed-pair-writer.ts';

test('disposable trusted fixed paired writer runs exact V3 admission on the same transaction',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.GITHUB_REF_TYPE,'branch');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m4-sealed-pair-writer-qualification');assert.equal(process.env.EXPENSEER_CI_PAIR_WRITER,'1');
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

  const id=(n:number)=>'64000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const scopes=Array.from({length:4},(_,i)=>({workspaceId:id(i+1),userId:id(100+i),sourceId:id(200+i),targetId:id(300+i)}));
  const [good,blocked,foreign,noV3]=scopes;
  type Scope=typeof good;
  const c3='personal-currency-v3',audience='pair-fixture-v1';
  const request=(scope:Scope)=>({workspaceId:scope.workspaceId,key:randomUUID(),sourceId:scope.sourceId,targetId:scope.targetId,
    sourceAmount:'1.23',targetAmount:'185',rate:'150',audience});
  type Request=ReturnType<typeof request>;
  const issueSql='SELECT expenseer_pair_fixture.issue($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS proof';
  const beginSql='SELECT expenseer_pair_fixture.begin_pair($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result';
  const issueArgs=(scope:Scope,r:Request)=>[r.workspaceId,scope.userId,r.key,r.sourceId,r.targetId,r.sourceAmount,r.targetAmount,r.rate,r.audience,60];
  const beginArgs=(proof:string,r:Request)=>[proof,r.workspaceId,r.key,r.sourceId,r.targetId,r.sourceAmount,r.targetAmount,r.rate,r.audience];
  const issue=async(scope:Scope,r:Request)=>{
    const {rows}=await broker.query<{proof:string}>(issueSql,issueArgs(scope,r));assert.equal(rows.length,1);assert.match(rows[0].proof,/^[a-f0-9-]{72}$/);return rows[0].proof;
  };
  const create=(proof:string,r:Request)=>createFixedFixturePair(writer,proof,r);
  const denied={code:'42501'},unfinished={code:'23514'};
  const counts=async(scope?:Scope)=>{
    const {rows}=await owner.query<{pairs:number;attempts:number;receipts:number}>('SELECT '+
      '(SELECT count(*)::int FROM public.foreign_currency_transfer_records WHERE ($1::uuid IS NULL OR workspace_id=$1)) AS pairs,'+
      '(SELECT count(*)::int FROM expenseer_pair_fixture.attempts WHERE ($1::uuid IS NULL OR workspace_id=$1)) AS attempts,'+
      '(SELECT count(*)::int FROM expenseer_pair_fixture.receipts WHERE ($1::uuid IS NULL OR workspace_id=$1)) AS receipts',[scope?.workspaceId??null]);return rows[0];
  };
  const empty={pairs:0,attempts:0,receipts:0},one={pairs:1,attempts:1,receipts:1};
  const setActive=(scope:Scope,active:boolean)=>broker.query('SELECT expenseer_pair_fixture.set_active($1,$2,$3)',[scope.workspaceId,scope.userId,active]);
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
    const ddl=await readFile(new URL('../server/m4/sealed-pair-fixture.sql',import.meta.url),'utf8');
    await inTransaction(owner,async client=>{await client.query(ddl);});
    await inTransaction(owner,async client=>{
      for(let i=0;i<scopes.length;i++){
        const s=scopes[i];
        await client.query("INSERT INTO public.users(id,email,name,password_hash,verified_at) VALUES($1,$2,'Fictional fixed pair writer','not-a-login-secret',now())",[s.userId,'sealed-pair-fixture-'+i+'@example.test']);
        await client.query("INSERT INTO public.workspaces(id,name) VALUES($1,'Fictional workspace')",[s.workspaceId]);
        await client.query("INSERT INTO public.memberships(workspace_id,user_id,role) VALUES($1,$2,'owner')",[s.workspaceId,s.userId]);
        await client.query("INSERT INTO public.subscriptions(workspace_id,plan_code,status) VALUES($1,'free','active')",[s.workspaceId]);
        await client.query('INSERT INTO expenseer_pair_fixture.authority(workspace_id,principal_id) VALUES($1,$2)',[s.workspaceId,s.userId]);

        await client.query("INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v2')",[s.workspaceId,s.userId]);
        if(s!==noV3)await client.query("INSERT INTO public.foreign_currency_transfer_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v3')",[s.workspaceId,s.userId]);
        await client.query("INSERT INTO public.foreign_currency_accounts(workspace_id,owner_user_id,id,name,kind,currency_code,minor_digits,opening_minor) VALUES($1,$2,$3,'fixture-usd','savings','USD',2,0),($1,$2,$4,'fixture-jpy','savings','JPY',0,0)",[s.workspaceId,s.userId,s.sourceId,s.targetId]);
        await client.query("INSERT INTO public.categories(workspace_id,id,name,kind) SELECT $1,gen_random_uuid(),'Fixture category '||n,'expense' FROM generate_series(1,$2::integer) n",[s.workspaceId,s===blocked?1001:1]);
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
      await assert.rejects(pool.query('SELECT * FROM expenseer_pair_fixture.proofs'),denied);
      await assert.rejects(pool.query('SELECT password_hash FROM public.users'),denied);
      await assert.rejects(pool.query('CREATE TEMP TABLE forged_context(id integer)'),denied);
      await assert.rejects(pool.query('CREATE TABLE public.forged_context(id integer)'),denied);
    }
    await assert.rejects(runtime.query('SET ROLE expenseer_fx_writer_test'),denied);
    await assert.rejects(writer.query('SELECT 1 FROM public.foreign_currency_release_permits FOR SHARE'),denied);
    assert.equal((await writer.query('SELECT count(id)::int AS count FROM public.users')).rows[0].count,0);
    assert.equal((await writer.query('SELECT count(id)::int AS count FROM public.categories')).rows[0].count,0);

    const item=request(good),proof=await issue(good,item);
    await assert.rejects(issue(noV3,request(noV3)),denied);
    await assert.rejects(issue(good,{...item,targetId:foreign.targetId}),denied);
    await assert.rejects(issue(good,{...item,targetAmount:'184'}),denied);
    await assert.rejects(runtime.query(issueSql,issueArgs(good,item)),denied);
    await assert.rejects(writer.query(issueSql,issueArgs(good,item)),denied);
    await assert.rejects(runtime.query(beginSql,beginArgs(proof,item)),denied);
    await assert.rejects(broker.query(beginSql,beginArgs(proof,item)),denied);
    await assert.rejects(create(proof,{...item,workspaceId:foreign.workspaceId}),denied);
    await assert.rejects(create(proof,{...item,targetId:foreign.targetId}),denied);
    await assert.rejects(create(proof,{...item,key:randomUUID()}),denied);
    await assert.rejects(writer.query(beginSql,beginArgs(proof,{...item,targetAmount:'184'})),denied);
    assert.deepEqual(await counts(),empty);
    await assert.rejects(writer.query(beginSql,beginArgs(proof,item)),unfinished);
    assert.deepEqual(await counts(),empty);
    await assert.rejects(writer.query('SELECT expenseer_pair_fixture.finalize_pair($1)',[item.key]),denied);
    const scopeClient=await writer.connect();
    try{
      await scopeClient.query('BEGIN');
      await scopeClient.query(beginSql,beginArgs(proof,item));
      assert.deepEqual((await scopeClient.query('SELECT id FROM public.foreign_currency_transfer_records')).rows,[{id:item.key}]);
      assert.equal((await scopeClient.query('SELECT count(id)::int AS count FROM public.foreign_currency_accounts WHERE workspace_id=$1',[foreign.workspaceId])).rows[0].count,0);
      assert.deepEqual((await scopeClient.query('SELECT id FROM public.users')).rows,[{id:good.userId}]);
      await scopeClient.query("SELECT set_config('app.workspace',$1,false)",[foreign.workspaceId]);
      assert.equal((await scopeClient.query('SELECT count(id)::int AS count FROM public.categories WHERE workspace_id=$1',[foreign.workspaceId])).rows[0].count,0);
      await scopeClient.query('ROLLBACK');
    }finally{await scopeClient.query('ROLLBACK').catch(()=>undefined);scopeClient.release();}
    assert.deepEqual(await counts(),empty);
    const [receipt,replayed]=await Promise.all([create(proof,item),create(proof,item)]);
    assert.deepEqual(replayed,receipt);assert.equal(receipt.debitMinor,'-123');assert.equal(receipt.creditMinor,'185');assert.equal(receipt.rounded,true);
    assert.deepEqual(await counts(good),one);
    const v3=foreignCurrencyTransferRecords(owner,{enabled:true,exportContract:c3});
    const doc=JSON.parse(await v3.exportJson({workspaceId:good.workspaceId,userId:good.userId}));
    assert.deepEqual(doc.foreignTransferRecords,[receipt]);
    const projections=doc.foreignAccountProjections;
    assert.equal(projections.length,2);
    assert.deepEqual(projections.find((p:{accountId:string})=>p.accountId===good.sourceId),
      {accountId:good.sourceId,currencyCode:'USD',minorDigits:2,openingMinor:'0',transferDeltaMinor:'-123',projectedMinor:'-123'});
    assert.deepEqual(projections.find((p:{accountId:string})=>p.accountId===good.targetId),
      {accountId:good.targetId,currencyCode:'JPY',minorDigits:0,openingMinor:'0',transferDeltaMinor:'185',projectedMinor:'185'});
    await assert.rejects(readPersonalCurrencyJson(owner,{workspaceId:good.workspaceId,userId:good.userId},{enabled:true,exportContract:'personal-currency-v2'}),{code:'currency_v3_export_required'});
    const other=JSON.parse(await v3.exportJson({workspaceId:foreign.workspaceId,userId:foreign.userId}));
    assert.deepEqual(other.foreignTransferRecords,[]);
    const over=request(blocked),overProof=await issue(blocked,over);
    await assert.rejects(create(overProof,over),{code:'currency_v3_export_unavailable'});
    assert.deepEqual(await counts(blocked),empty);
    const stale=request(good),staleProof=await issue(good,stale);
    await lockedEdit(good,'UPDATE public.foreign_currency_accounts SET version=version+1 WHERE workspace_id=$1 AND id=$2',[good.workspaceId,good.sourceId]);
    await assert.rejects(create(staleProof,stale),denied);await assert.rejects(create(proof,item),denied);
    const fresh=request(good),freshProof=await issue(good,fresh);
    await setActive(good,false);await assert.rejects(create(freshProof,fresh),denied);
    await setActive(good,true);await assert.rejects(create(freshProof,fresh),denied);
    await assert.rejects(create(await issue(good,item),item),denied);
    const permit=request(foreign),permitProof=await issue(foreign,permit);
    await lockedEdit(foreign,'DELETE FROM public.foreign_currency_transfer_release_permits WHERE workspace_id=$1',[foreign.workspaceId]);
    await assert.rejects(create(permitProof,permit),denied);
    assert.deepEqual(await counts(),one);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM expenseer_pair_fixture.attempts WHERE NOT complete')).rows[0].count,0);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.foreign_currency_accounts WHERE opening_minor<>0')).rows[0].count,0);
    assert.equal((await writer.query('SELECT count(id)::int AS count FROM public.foreign_currency_transfer_records')).rows[0].count,0);
    assert.deepEqual(await metadata(),original);assert.deepEqual(await migrate(owner),[]);
    for(const table of ['accounts','transactions','ledger_entries','idempotency_keys','sessions','local_auth_tokens']){
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.'+table)).rows[0].count,0);
    }
  }finally{await Promise.all([owner.end(),broker.end(),writer.end(),runtime.end()]);}
});
