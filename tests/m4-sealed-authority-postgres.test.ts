import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { Pool,PoolClient } from 'pg';
import { localDatabaseUrl } from '../server/config.ts';
import { database,inTransaction } from '../server/db.ts';
import { migrate } from '../server/migrate.ts';

test('disposable sealed authority binds broker proof and serializes fixture admission',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.GITHUB_REF_TYPE,'branch');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m4-sealed-writer-authority-qualification');assert.equal(process.env.EXPENSEER_CI_SEALED_AUTHORITY,'1');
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
    const {rows}=await pool.query(`SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=current_user AND current_user=$1
      AND current_user=session_user AND current_database()='expenseer_test' AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432
      AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication
      AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid)
      AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')`,[role]);assert.equal(rows.length,1);
  };
  const id=(n:number)=>'60000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const scopes=Array.from({length:10},(_,i)=>({workspace:id(i+1),principal:id(100+i)}));
  const [a,b,c,d]=scopes;
  const audience='sealed-writer-fixture-v1';
  type Scope=typeof a;
  type Request={scope:Scope;kind:string;value:string;key:string;audience:string};
  const request=(scope:Scope,kind='fixture-fx',value='a',key:string=randomUUID()):Request=>({scope,kind,value,key,audience});
  const issueSql='SELECT expenseer_authority_fixture.issue_proof($1,$2,$3,$4,$5,$6,$7) AS proof';
  const writeSql='SELECT expenseer_authority_fixture.write_record($1,$2,$3,$4,$5,$6) AS id';
  const issueArgs=(r:Request,ttl:number)=>[r.scope.workspace,r.scope.principal,r.kind,r.value,r.key,r.audience,ttl];
  const writeArgs=(proof:string,r:Request)=>[proof,r.scope.workspace,r.kind,r.value,r.key,r.audience];
  const issue=async(r:Request,ttl=60)=>{
    const proof=(await broker.query<{proof:string}>(issueSql,issueArgs(r,ttl))).rows[0].proof;
    assert.match(proof,/^[a-f0-9-]{72}$/);return proof;
  };
  const write=async(proof:string,r:Request,db:Pool|PoolClient=writer)=>(await db.query<{id:string}>(writeSql,writeArgs(proof,r))).rows[0].id;
  const setActive=(scope:Scope,active:boolean,db:Pool|PoolClient=broker)=>db.query('SELECT expenseer_authority_fixture.set_active($1,$2,$3)',[scope.workspace,scope.principal,active]);
  const count=async(scope:Scope)=>{
    const {rows}=await owner.query<{records:number;receipts:number}>(`SELECT
      (SELECT count(*)::int FROM expenseer_authority_fixture.records WHERE workspace_id=$1) AS records,
      (SELECT count(*)::int FROM expenseer_authority_fixture.receipts WHERE workspace_id=$1) AS receipts`,[scope.workspace]);return rows[0];
  };
  const waitForLock=async(pid:number)=>{
    for(let i=0;i<200;i++){
      const {rows}=await owner.query<{waiting:boolean}>(`SELECT EXISTS(SELECT 1 FROM pg_locks
        WHERE pid=$1 AND locktype='advisory' AND NOT granted) AS waiting`,[pid]);
      if(rows[0].waiting)return;await delay(25);
    }
    throw new Error('fixture_lock_wait_unobserved');
  };
  const pid=async(db:PoolClient)=>(await db.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const denied={code:'42501'},mismatch={code:'23505'},admission={code:'23514'};
  try{
    await identity(owner,'expenseer_test');
    for(const [pool,role] of [[broker,definitions[0][0]],[writer,definitions[1][0]],[runtime,definitions[2][0]]] as const)await identity(pool,role);
    assert.equal((await migrate(owner)).length,12);
    const metadata=async()=>(await owner.query(`SELECT c.relname,x.conname,pg_get_constraintdef(x.oid) AS definition FROM pg_constraint x
      JOIN pg_class c ON c.oid=x.conrelid WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname,x.conname`)).rows;
    const original=await metadata();
    const ddl=await readFile(new URL('../server/m4/sealed-authority-fixture.sql',import.meta.url),'utf8');
    await inTransaction(owner,async client=>{await client.query(ddl);});
    // Four enabled scopes, then disabled/identity policy cases.
    for(let i=0;i<scopes.length;i++){
      const scope=scopes[i];
      await owner.query(`INSERT INTO expenseer_authority_fixture.policy(workspace_id,principal_id,active,verified,owner_role,free_plan,operational_admin,permit)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[scope.workspace,scope.principal,i!==4,i!==5,i!==6,i!==7,i===8,i!==9]);
    }
    const first=request(a);
    for(const input of scopes.slice(4))await assert.rejects(issue(request(input)),denied);
    await assert.rejects(issue(request({...a,principal:b.principal})),denied);
    await assert.rejects(issue({...first,audience:'wrong-audience'}),denied);
    await assert.rejects(issue(first,61),denied);
    const proof=await issue(first);
    assert.equal((await owner.query("SELECT count(*)::int AS count FROM expenseer_authority_fixture.proofs WHERE digest=sha256(convert_to($1,'UTF8'))",[proof])).rows[0].count,1);
    // All actors can connect only to fixture DB; no role memberships, direct
    // authority-table reads/writes or writer role switching for shared runtime.
    for(const pool of [runtime,writer]){
      await assert.rejects(pool.query(issueSql,issueArgs(first,60)),denied);
      await assert.rejects(pool.query('SELECT * FROM expenseer_authority_fixture.proofs'),denied);
      await assert.rejects(pool.query('SELECT expenseer_authority_fixture.require_policy($1,$2)',[a.workspace,a.principal]),denied);
      await assert.rejects(pool.query('SELECT expenseer_authority_fixture.set_active($1,$2,true)',[a.workspace,a.principal]),denied);
      await assert.rejects(pool.query("UPDATE expenseer_authority_fixture.policy SET active=true"),denied);
      await assert.rejects(pool.query('SELECT 1 FROM expenseer_authority_fixture.policy FOR SHARE'),denied);
      for(const kind of ['fixture-fx','fixture-legacy'])await assert.rejects(pool.query(`INSERT INTO expenseer_authority_fixture.records
        (workspace_id,principal_id,record_id,command_kind,command_value) VALUES($1,$2,$3,$4,'a')`,[a.workspace,a.principal,randomUUID(),kind]),denied);
      await assert.rejects(pool.query('DELETE FROM expenseer_authority_fixture.receipts'),denied);
      await assert.rejects(pool.query('TRUNCATE expenseer_authority_fixture.records'),denied);
      await assert.rejects(pool.query('INSERT INTO public.transactions(id) VALUES($1)',[randomUUID()]),denied);
    }
    await assert.rejects(runtime.query('SET ROLE expenseer_fx_writer_test'),denied);
    await assert.rejects(runtime.query('SET ROLE expenseer_fx_broker_test'),denied);
    await assert.rejects(runtime.query(writeSql,writeArgs(proof,first)),denied);
    await assert.rejects(broker.query(writeSql,writeArgs(proof,first)),denied);
    const forged=randomUUID()+randomUUID();
    await runtime.query('INSERT INTO expenseer_authority_fixture.legacy_sessions(token,claimed_principal,claimed_workspace) VALUES($1,$2,$3)',[forged,a.principal,a.workspace]);
    const attacker=await writer.connect();
    try{
      await attacker.query("SELECT set_config('app.principal',$1,false),set_config('app.workspace',$2,false)",[a.principal,a.workspace]);
      await assert.rejects(write(forged,first,attacker),denied);
      await assert.rejects(write(proof,{...first,scope:b},attacker),denied);
      await assert.rejects(write(proof,{...first,kind:'fixture-legacy'},attacker),denied);
      await assert.rejects(write(proof,{...first,value:'b'},attacker),denied);
      await assert.rejects(write(proof,{...first,key:randomUUID()},attacker),denied);
      await assert.rejects(write(proof,{...first,audience:'wrong-audience'},attacker),denied);
    }finally{attacker.release();}
    assert.deepEqual(await count(a),{records:0,receipts:0});
    // Current policy is checked before exact key replay. A newly issued proof
    // of the same authorized command replays, mismatching payload cannot.
    const recorded=await write(proof,first);assert.equal(await write(proof,first),recorded);
    assert.equal(await write(await issue(first),first),recorded);
    const different={...first,value:'b'};await assert.rejects(write(await issue(different),different),mismatch);
    assert.deepEqual(await count(a),{records:1,receipts:1});
    // Both nonfinancial kinds contend for one remaining aggregate capacity.
    const second=request(a,'fixture-legacy','b'),third=request(a,'fixture-fx','c');
    const [secondProof,thirdProof]=await Promise.all([issue(second),issue(third)]);
    const competed=await Promise.allSettled([write(secondProof,second),write(thirdProof,third)]);
    const successes=competed.filter(r=>r.status==='fulfilled'),failures=competed.filter(r=>r.status==='rejected');
    assert.equal(successes.length,1);assert.equal(failures.length,1);assert.equal((failures[0].reason as {code:string}).code,admission.code);
    assert.deepEqual(await count(a),{records:2,receipts:2});
    const failedRequest=competed[0].status==='rejected'?second:third,failedProof=competed[0].status==='rejected'?secondProof:thirdProof;
    await assert.rejects(write(failedProof,failedRequest),admission);assert.deepEqual(await count(a),{records:2,receipts:2});
    // Revocation wins the common lock. Writer starts while revoke transaction
    // has not committed, waits, then must re-read the committed generation.
    const bReq=request(b),bProof=await issue(bReq),revoker=await broker.connect(),waitingWriter=await writer.connect();
    try{
      await revoker.query('BEGIN');await setActive(b,false,revoker);
      const waitingPid=await pid(waitingWriter);
      const deniedWrite=assert.rejects(write(bProof,bReq,waitingWriter),denied);
      await waitForLock(waitingPid);await revoker.query('COMMIT');await deniedWrite;
    }finally{await revoker.query('ROLLBACK').catch(()=>undefined);revoker.release();waitingWriter.release();}
    assert.deepEqual(await count(b),{records:0,receipts:0});await assert.rejects(issue(bReq),denied);
    await setActive(b,true);await assert.rejects(write(bProof,bReq),denied);
    const freshB=await issue(bReq);await write(freshB,bReq);assert.deepEqual(await count(b),{records:1,receipts:1});
    // Inverse ordering: admitted write locks first; revocation waits and then
    // commits. The already committed result is durable but later replay denied.
    const cReq=request(c,'fixture-legacy'),cProof=await issue(cReq),firstWriter=await writer.connect(),waitingBroker=await broker.connect();
    try{
      await firstWriter.query('BEGIN');await write(cProof,cReq,firstWriter);
      const waitingPid=await pid(waitingBroker),revocation=setActive(c,false,waitingBroker);
      await waitForLock(waitingPid);await firstWriter.query('COMMIT');await revocation;
    }finally{await firstWriter.query('ROLLBACK').catch(()=>undefined);firstWriter.release();waitingBroker.release();}
    assert.deepEqual(await count(c),{records:1,receipts:1});await assert.rejects(write(cProof,cReq),denied);
    await setActive(c,true);await assert.rejects(write(await issue(cReq),cReq),denied);assert.deepEqual(await count(c),{records:1,receipts:1});
    // Expiration observed after waiting, not transaction start.
    const dReq=request(d),shortProof=await issue(dReq,1),holder=await broker.connect(),expiringWriter=await writer.connect();
    try{
      await holder.query('BEGIN');
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:sealed-authority-fixture:v1:'||($1::uuid)::text,0))",[d.workspace]);
      const waitingPid=await pid(expiringWriter),expired=assert.rejects(write(shortProof,dReq,expiringWriter),denied);
      await waitForLock(waitingPid);await delay(1200);await holder.query('COMMIT');await expired;
    }finally{await holder.query('ROLLBACK').catch(()=>undefined);holder.release();expiringWriter.release();}
    assert.deepEqual(await count(d),{records:0,receipts:0});
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM expenseer_authority_fixture.records')).rows[0].count,4);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM expenseer_authority_fixture.receipts')).rows[0].count,4);
    assert.deepEqual(await metadata(),original);assert.deepEqual(await migrate(owner),[]);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.users')).rows[0].count,0);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.transactions')).rows[0].count,0);
    assert.equal((await owner.query("SELECT to_regclass('public.foreign_currency_accounts') IS NULL AS absent")).rows[0].absent,true);
  }finally{await Promise.all([owner.end(),broker.end(),writer.end(),runtime.end()]);}
});
