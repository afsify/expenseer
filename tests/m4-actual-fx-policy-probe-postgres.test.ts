import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { Pool,PoolClient } from 'pg';
import { localDatabaseUrl } from '../server/config.ts';
import { database,inTransaction } from '../server/db.ts';
import { migrate } from '../server/migrate.ts';

test('disposable actual FX schema policy probe retains row locks without direct writer grants',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.GITHUB_REF_TYPE,'branch');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m4-actual-schema-policy-probe-qualification');assert.equal(process.env.EXPENSEER_CI_FX_POLICY_PROBE,'1');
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
    const {rows}=await pool.query(`SELECT 1 FROM pg_roles WHERE rolname=current_user AND current_user=$1 AND current_user=session_user
      AND current_database()='expenseer_test' AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432
      AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication
      AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid)
      AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')`,[role]);assert.equal(rows.length,1);
  };
  const id=(n:number)=>'62000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const scopes=Array.from({length:6},(_,i)=>({workspace:id(i+1),principal:id(100+i),source:id(200+i*3),target:id(201+i*3),same:id(202+i*3)}));
  const [a,b,v2,unpermitted,unverified,admin]=scopes;
  const operation='inspect-pair-policy',audience='fx-policy-probe-fixture-v1';
  type Scope=typeof a;
  type Probe={scope:Scope;source:string;target:string;operation:string;key:string;audience:string};
  const probe=(scope:Scope):Probe=>({scope,source:scope.source,target:scope.target,operation,key:randomUUID(),audience});
  const issueSql='SELECT expenseer_fx_policy_fixture.issue_probe($1,$2,$3,$4,$5,$6,$7,$8) AS proof';
  const probeSql='SELECT expenseer_fx_policy_fixture.probe_pair($1,$2,$3,$4,$5,$6,$7) AS allowed';
  const issueArgs=(r:Probe,ttl=60)=>[r.scope.workspace,r.scope.principal,r.source,r.target,r.operation,r.key,r.audience,ttl];
  const probeArgs=(proof:string,r:Probe)=>[proof,r.scope.workspace,r.source,r.target,r.operation,r.key,r.audience];
  const issue=async(r:Probe)=>{
    const {rows}=await broker.query<{proof:string}>(issueSql,issueArgs(r));assert.equal(rows.length,1);assert.match(rows[0].proof,/^[a-f0-9-]{72}$/);return rows[0].proof;
  };
  const check=async(proof:string,r:Probe,db:Pool|PoolClient=writer)=>{
    const result=await db.query<{allowed:boolean}>(probeSql,probeArgs(proof,r));assert.deepEqual(result.rows,[{allowed:true}]);
  };
  const setActive=(scope:Scope,active:boolean)=>broker.query('SELECT expenseer_fx_policy_fixture.set_active($1,$2,$3)',[scope.workspace,scope.principal,active]);
  const lock=async(db:PoolClient,scope:Scope)=>{
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:workspace-mutation:v1:'||($1::uuid)::text,0))",[scope.workspace]);
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:foreign-currency-account:v1:'||($1::uuid)::text,0))",[scope.workspace]);
  };
  const edit=async(scope:Scope,sql:string,args:unknown[])=>inTransaction(owner,async client=>{await lock(client,scope);await client.query(sql,args);});
  const waitForLock=async(pid:number)=>{
    for(let i=0;i<200;i++){
      const {rows}=await owner.query<{waiting:boolean}>(`SELECT EXISTS(SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype='advisory' AND NOT granted) AS waiting`,[pid]);
      if(rows[0].waiting)return;await delay(25);
    }
    throw new Error('fixture_lock_wait_unobserved');
  };
  const denied={code:'42501'};
  try{
    await identity(owner,'expenseer_test');
    for(const [pool,role] of [[broker,definitions[0][0]],[writer,definitions[1][0]],[runtime,definitions[2][0]]] as const)await identity(pool,role);
    assert.equal((await migrate(owner)).length,12);
    for(const filename of ['013_foreign_currency_accounts.up.sql','014_foreign_currency_transfers.up.sql']){
      const ddl=await readFile(new URL('../server/m4/release/'+filename,import.meta.url),'utf8');
      await inTransaction(owner,async client=>{await client.query(ddl);});
    }
    const metadata=async()=>(await owner.query(`SELECT c.relname,x.conname,pg_get_constraintdef(x.oid) AS definition FROM pg_constraint x
      JOIN pg_class c ON c.oid=x.conrelid WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname,x.conname`)).rows;
    const original=await metadata();
    const ddl=await readFile(new URL('../server/m4/actual-fx-policy-probe-fixture.sql',import.meta.url),'utf8');
    await inTransaction(owner,async client=>{await client.query(ddl);});
    // Owner-controlled synthetic setup only. No working password/session,
    // contact recipient, nonzero opening or actual financial record.
    await inTransaction(owner,async client=>{
      for(let i=0;i<scopes.length;i++){
        const scope=scopes[i];
        await client.query(`INSERT INTO public.users(id,email,name,password_hash,verified_at)
          VALUES($1,$2,'Fictional policy fixture','not-a-login-secret',CASE WHEN $3::boolean THEN now() ELSE NULL END)`,[scope.principal,'sealed-policy-fixture-'+i+'@example.test',scope!==unverified]);
        await client.query("INSERT INTO public.workspaces(id,name) VALUES($1,'Fictional policy workspace')",[scope.workspace]);
        await client.query("INSERT INTO public.memberships(workspace_id,user_id,role) VALUES($1,$2,'owner')",[scope.workspace,scope.principal]);
        await client.query("INSERT INTO public.subscriptions(workspace_id,plan_code,status) VALUES($1,'free','active')",[scope.workspace]);
        await client.query('INSERT INTO expenseer_fx_policy_fixture.authority(workspace_id,principal_id) VALUES($1,$2)',[scope.workspace,scope.principal]);
        if(scope===admin)await client.query('INSERT INTO public.operational_admins(user_id) VALUES($1)',[scope.principal]);
        if(scope===unpermitted)continue;
        await client.query("INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v2')",[scope.workspace,scope.principal]);
        if(scope!==v2)await client.query("INSERT INTO public.foreign_currency_transfer_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v3')",[scope.workspace,scope.principal]);
        await client.query(`INSERT INTO public.foreign_currency_accounts(workspace_id,owner_user_id,id,name,kind,currency_code,minor_digits,opening_minor)
          VALUES($1,$2,$3,'Fixture source','cash','USD',2,0),($1,$2,$4,'Fixture target','cash','JPY',0,0),($1,$2,$5,'Fixture same','cash','USD',2,0)`,
          [scope.workspace,scope.principal,scope.source,scope.target,scope.same]);
      }
    });
    // No public-table or column reads/writes/grant options for ANY caller.
    // No production read bridge or actual provisioner grants are applied.
    for(const [pool,role] of [[broker,definitions[0][0]],[writer,definitions[1][0]],[runtime,definitions[2][0]]] as const){
      const grants=await owner.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind IN ('r','v')
        AND (EXISTS(SELECT 1 FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) x(p)
          WHERE has_table_privilege($1,c.oid,x.p))
          OR EXISTS(SELECT 1 FROM pg_attribute a CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) x(p)
            WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND has_column_privilege($1,c.oid,a.attnum,x.p)))`,[role]);
      assert.equal(grants.rowCount,0);
      assert.equal((await owner.query("SELECT count(*)::int AS count FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.prosecdef AND has_function_privilege($1,p.oid,'EXECUTE')",[role])).rows[0].count,0);
      for(const table of ['users','memberships','subscriptions','foreign_currency_units','foreign_currency_release_permits','foreign_currency_transfer_release_permits','foreign_currency_accounts'])
        await assert.rejects(pool.query('SELECT 1 FROM public.'+table+' LIMIT 1 FOR SHARE'),denied);
      await assert.rejects(pool.query("UPDATE public.foreign_currency_release_permits SET export_contract=export_contract"),denied);
      await assert.rejects(pool.query("UPDATE public.foreign_currency_accounts SET archived_at=now()"),denied);
      await assert.rejects(pool.query('INSERT INTO public.foreign_currency_transfer_records(id) VALUES($1)',[randomUUID()]),denied);
      await assert.rejects(pool.query('INSERT INTO public.transactions(id) VALUES($1)',[randomUUID()]),denied);
      await assert.rejects(pool.query('INSERT INTO public.accounts(id) VALUES($1)',[randomUUID()]),denied);
      await assert.rejects(pool.query('INSERT INTO public.idempotency_keys(key) VALUES($1)',[randomUUID()]),denied);
      await assert.rejects(pool.query('SELECT * FROM expenseer_fx_policy_fixture.proofs'),denied);
      await assert.rejects(pool.query('SELECT expenseer_fx_policy_fixture.require_pair($1,$2,$3,$4)',[a.workspace,a.principal,a.source,a.target]),denied);
      await assert.rejects(pool.query('UPDATE expenseer_fx_policy_fixture.authority SET active=true'),denied);
    }
    const first=probe(a);
    for(const invalid of [probe(v2),probe(unpermitted),probe(unverified),probe(admin),{...first,scope:{...a,principal:b.principal}},
      {...first,target:b.target},{...first,target:a.same},{...first,target:a.source}])await assert.rejects(issue(invalid),denied);
    const initial=await issue(first);await check(initial,first);
    await assert.rejects(runtime.query(issueSql,issueArgs(first)),denied);await assert.rejects(writer.query(issueSql,issueArgs(first)),denied);
    await assert.rejects(runtime.query(probeSql,probeArgs(initial,first)),denied);await assert.rejects(broker.query(probeSql,probeArgs(initial,first)),denied);
    await assert.rejects(runtime.query('SET ROLE expenseer_fx_writer_test'),denied);
    await assert.rejects(check(initial,{...first,scope:b}),denied);await assert.rejects(check(initial,{...first,target:a.same}),denied);
    await assert.rejects(check(initial,{...first,key:randomUUID()}),denied);await assert.rejects(check(initial,{...first,audience:'wrong'}),denied);
    const other=probe(b);await check(await issue(other),other);
    // Actual version metadata changes after issue. Old bound proof cannot
    // authorize even though account remains active and currencies unchanged.
    await edit(a,'UPDATE public.foreign_currency_accounts SET version=version+1 WHERE workspace_id=$1 AND id=$2',[a.workspace,a.source]);
    await assert.rejects(check(initial,first),denied);const fresh=await issue(first);await check(fresh,first);
    // Actual account archive commits while the definer waits for the real
    // workspace lock; post-lock policy must see the archived row and deny.
    const mutator=await owner.connect(),waiting=await writer.connect();
    let pending:Promise<void>|undefined;
    try{
      await mutator.query('BEGIN');await lock(mutator,a);
      await mutator.query('UPDATE public.foreign_currency_accounts SET archived_at=now(),version=version+1 WHERE workspace_id=$1 AND id=$2',[a.workspace,a.target]);
      const {rows:[{pid}]}=await waiting.query<{pid:number}>('SELECT pg_backend_pid() AS pid');
      pending=assert.rejects(check(fresh,first,waiting),denied);
      await waitForLock(pid);await mutator.query('COMMIT');await pending;
    }finally{
      await mutator.query('ROLLBACK').catch(()=>undefined);await pending?.catch(()=>undefined);mutator.release();waiting.release();
    }
    await assert.rejects(issue(first),denied);
    await edit(a,'UPDATE public.foreign_currency_accounts SET archived_at=NULL,version=version+1 WHERE workspace_id=$1 AND id=$2',[a.workspace,a.target]);
    await assert.rejects(check(fresh,first),denied);
    const restored=await issue(first);await check(restored,first);
    // Actual v3 release permit is no longer present, not just a fake flag.
    // Zero prospective records allow fixture owner deletion without FK error.
    await edit(a,'DELETE FROM public.foreign_currency_transfer_release_permits WHERE workspace_id=$1',[a.workspace]);
    await assert.rejects(check(restored,first),denied);await assert.rejects(issue(first),denied);
    // Another scope remains authorized until actual membership policy changes.
    const onB=await issue(other);await check(onB,other);
    await edit(b,'INSERT INTO public.operational_admins(user_id) VALUES($1)',[b.principal]);
    await assert.rejects(check(onB,other),denied);await assert.rejects(issue(other),denied);
    await edit(b,'DELETE FROM public.operational_admins WHERE user_id=$1',[b.principal]);
    await setActive(b,false);await assert.rejects(check(onB,other),denied);await setActive(b,true);
    await assert.rejects(check(onB,other),denied);const reauthorized=await issue(other);await check(reauthorized,other);
    await edit(b,'UPDATE public.users SET verified_at=NULL WHERE id=$1',[b.principal]);
    await assert.rejects(check(reauthorized,other),denied);await assert.rejects(issue(other),denied);
    // All function effects are only disposable proof metadata. No actual FX
    // record or ordinary financial/idempotency/session row was written.
    assert.deepEqual(await metadata(),original);assert.deepEqual(await migrate(owner),[]);
    for(const table of ['foreign_currency_transfer_records','transactions','accounts','ledger_entries','idempotency_keys','sessions','local_auth_tokens']){
      assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.'+table)).rows[0].count,0);
    }
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.foreign_currency_accounts WHERE opening_minor<>0')).rows[0].count,0);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.foreign_currency_accounts')).rows[0].count,15);
  }finally{await Promise.all([owner.end(),broker.end(),writer.end(),runtime.end()]);}
});
