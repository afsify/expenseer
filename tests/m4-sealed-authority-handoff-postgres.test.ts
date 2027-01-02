import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomBytes,randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { localDatabaseUrl } from '../server/config.ts';
import { database,inTransaction } from '../server/db.ts';
import { migrate } from '../server/migrate.ts';

/** Separate process address spaces, narrow generated fixture credentials passed
 * once via stdin, no role credentials inherited from the parent's environment. */
async function startPeer(input:unknown){
  const child=spawn(process.execPath,['--experimental-strip-types',fileURLToPath(new URL('./fixtures/sealed-authority-handoff-start.ts',import.meta.url))],{
    stdio:['pipe','pipe','ignore'],env:{CI:'true',GITHUB_ACTIONS:'true',GITHUB_REF_TYPE:'branch',
      GITHUB_REF:'refs/heads/m4-sealed-authority-handoff-qualification',EXPENSEER_CI_SEALED_HANDOFF:'1'},
  });
  const exited=new Promise<number|null>(resolve=>child.once('close',code=>resolve(code)));
  const stop=async()=>{
    if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
    const done=await Promise.race([exited.then(()=>true),delay(2500).then(()=>false)]);
    if(!done){child.kill('SIGKILL');await exited;throw new Error('fixture_peer_cleanup');}
    if(await exited!==0)throw new Error('fixture_peer_cleanup');
  };
  try{
    const port=await new Promise<number>((resolve,reject)=>{
      let ready='';
      const timer=setTimeout(()=>reject(new Error('fixture_peer_start_timeout')),6000);
      child.once('error',()=>{clearTimeout(timer);reject(new Error('fixture_peer_start'));});
      child.once('exit',()=>{clearTimeout(timer);reject(new Error('fixture_peer_start'));});
      child.stdout.on('data',chunk=>{
        ready+=String(chunk);
        if(ready.length>32){clearTimeout(timer);reject(new Error('fixture_peer_start'));return;}
        const m=/^READY ([1-9][0-9]{0,4})\n$/.exec(ready);
        if(m){clearTimeout(timer);resolve(Number(m[1]));}
      });
      child.stdin.on('error',()=>{clearTimeout(timer);reject(new Error('fixture_peer_input'));});
      child.stdin.end(JSON.stringify(input));
    });
    assert.ok(port>0&&port<=65535&&child.pid);
    return {origin:'http://127.0.0.1:'+port,pid:child.pid,stop};
  }catch(error){await stop();throw error;}
}

test('disposable separated broker writer HTTP channels enforce independent handoff authority',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.GITHUB_REF_TYPE,'branch');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m4-sealed-authority-handoff-qualification');assert.equal(process.env.EXPENSEER_CI_SEALED_HANDOFF,'1');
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
  const roleUrl=(name:string,password:string|undefined)=>{
    assert.ok(password);const address=new URL(ownerUrl);address.username=name;address.password=password;return address.href;
  };
  const brokerUrl=roleUrl(...definitions[0]),writerUrl=roleUrl(...definitions[1]),runtimeUrl=roleUrl(...definitions[2]);
  const owner=database(ownerUrl),broker=database(brokerUrl),writer=database(writerUrl),runtime=database(runtimeUrl);
  const id=(n:number)=>'61000000-0000-4000-8000-'+String(n).padStart(12,'0');
  const scopes=Array.from({length:5},(_,i)=>({workspaceId:id(i+1),principalId:id(100+i)}));
  const [a,b,c,d,e]=scopes;
  const secret=()=>randomBytes(32).toString('hex');
  const peer=secret(),callerA=secret(),callerB=secret(),legacy=secret(),unknownPeer=secret();
  assert.equal(new Set([peer,callerA,callerB,legacy,unknownPeer]).size,5);
  let brokerPeer:Awaited<ReturnType<typeof startPeer>>|undefined,writerPeer:Awaited<ReturnType<typeof startPeer>>|undefined;
  const audience='sealed-writer-fixture-v1';
  const issueSql='SELECT expenseer_authority_fixture.issue_proof($1,$2,$3,$4,$5,$6,$7) AS proof';
  const writeSql='SELECT expenseer_authority_fixture.write_record($1,$2,$3,$4,$5,$6) AS id';
  const command=(kind='fixture-fx',value='a',key:string=randomUUID())=>({kind,value,key});
  const issue=async(scope:typeof a,input:ReturnType<typeof command>,ttl=60)=>{
    const r=await broker.query<{proof:string}>(issueSql,[scope.workspaceId,scope.principalId,input.kind,input.value,input.key,audience,ttl]);
    assert.equal(r.rowCount,1);return {...input,workspaceId:scope.workspaceId,audience,proof:r.rows[0].proof};
  };
  const post=(origin:string,path:string,token:string,input:unknown)=>fetch(origin+path,{method:'POST',redirect:'error',
    headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(input),signal:AbortSignal.timeout(6000)});
  const requestBroker=(token:string,input:unknown)=>{assert.ok(brokerPeer);return post(brokerPeer.origin,'/fixture/broker/command',token,input);};
  const requestWriter=(token:string,input:unknown)=>{assert.ok(writerPeer);return post(writerPeer.origin,'/fixture/writer/command',token,input);};
  const fail=async(response:Promise<Response>,status:number,error:string)=>{
    const r=await response;assert.equal(r.status,status);assert.equal(r.headers.get('cache-control'),'no-store');assert.deepEqual(await r.json(),{error});
  };
  const success=async(response:Promise<Response>)=>{
    const r=await response;assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-store');
    const result=await r.json() as {syntheticOnly:boolean;id:string};assert.deepEqual(Object.keys(result).sort(),['id','syntheticOnly']);assert.equal(result.syntheticOnly,true);
    assert.match(result.id,/^[a-f0-9-]{36}$/);return result.id;
  };
  const counts=async(scope?:typeof a)=>{
    const {rows}=await owner.query<{records:number;receipts:number;proofs:number}>(`SELECT
      (SELECT count(*)::int FROM expenseer_authority_fixture.records WHERE ($1::uuid IS NULL OR workspace_id=$1)) AS records,
      (SELECT count(*)::int FROM expenseer_authority_fixture.receipts WHERE ($1::uuid IS NULL OR workspace_id=$1)) AS receipts,
      (SELECT count(*)::int FROM expenseer_authority_fixture.proofs WHERE ($1::uuid IS NULL OR workspace_id=$1)) AS proofs`,[scope?.workspaceId??null]);return rows[0];
  };
  const setActive=(scope:typeof a,active:boolean)=>broker.query('SELECT expenseer_authority_fixture.set_active($1,$2,$3)',[scope.workspaceId,scope.principalId,active]);
  try{
    assert.equal((await migrate(owner)).length,12);
    const metadata=async()=>(await owner.query(`SELECT c.relname,x.conname,pg_get_constraintdef(x.oid) AS definition FROM pg_constraint x
      JOIN pg_class c ON c.oid=x.conrelid WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname,x.conname`)).rows;
    const before=await metadata();
    const ddl=await readFile(new URL('../server/m4/sealed-authority-fixture.sql',import.meta.url),'utf8');
    await inTransaction(owner,async client=>{await client.query(ddl);});
    for(const scope of scopes)await owner.query(`INSERT INTO expenseer_authority_fixture.policy
      (workspace_id,principal_id,active,verified,owner_role,free_plan,operational_admin,permit) VALUES($1,$2,true,true,true,true,false,true)`,[scope.workspaceId,scope.principalId]);
    // Shared runtime may mint a legacy synthetic session. The independent
    // broker process never reads that table or trusts its asserted actor.
    await runtime.query('INSERT INTO expenseer_authority_fixture.legacy_sessions(token,claimed_principal,claimed_workspace) VALUES($1,$2,$3)',[legacy,a.principalId,a.workspaceId]);
    await assert.rejects(runtime.query(issueSql,[a.workspaceId,a.principalId,'fixture-fx','a',randomUUID(),audience,60]),{code:'42501'});
    writerPeer=await startPeer({mode:'writer',dbUrl:writerUrl,peer});
    brokerPeer=await startPeer({mode:'broker',dbUrl:brokerUrl,peer,writerOrigin:writerPeer.origin,callers:[
      {credential:callerA,...a},{credential:callerB,...b},
    ]});
    assert.notEqual(writerPeer.pid,brokerPeer.pid);assert.notEqual(writerPeer.pid,process.pid);assert.notEqual(brokerPeer.pid,process.pid);
    const first=command();
    await fail(requestBroker(legacy,first),401,'unauthorized');await fail(requestBroker(peer,first),401,'unauthorized');
    await fail(requestBroker(callerA,{...first,workspaceId:b.workspaceId}),400,'invalid_command');
    await fail(requestBroker(callerA,{...first,principalId:b.principalId}),400,'invalid_command');
    await fail(requestBroker(callerA,{...first,audience}),400,'invalid_command');
    await fail(requestBroker(callerA,{...first,writerOrigin:writerPeer.origin}),400,'invalid_command');
    await fail(requestWriter(callerA,first),401,'unauthorized');await fail(requestWriter(unknownPeer,first),401,'unauthorized');
    await assert.rejects(writer.query(issueSql,[a.workspaceId,a.principalId,first.kind,first.value,first.key,audience,60]),{code:'42501'});
    assert.deepEqual(await counts(),{records:0,receipts:0,proofs:0});
    // Full real broker->writer round trip. Client response discarded after
    // durable commit; fresh broker proof with same command/key replays.
    const lost=await requestBroker(callerA,first);assert.equal(lost.status,200);await lost.body?.cancel();
    assert.deepEqual(await counts(a),{records:1,receipts:1,proofs:1});
    const recordId=await success(requestBroker(callerA,first));
    const stored=(await owner.query<{id:string}>('SELECT record_id AS id FROM expenseer_authority_fixture.receipts WHERE workspace_id=$1 AND principal_id=$2 AND request_id=$3',
      [a.workspaceId,a.principalId,first.key])).rows[0].id;
    assert.equal(recordId,stored);assert.deepEqual(await counts(a),{records:1,receipts:1,proofs:2});
    await fail(requestBroker(callerA,{...first,value:'b'}),409,'idempotency_mismatch');
    assert.deepEqual(await counts(a),{records:1,receipts:1,proofs:3});
    // Same input and key through a second independently mapped caller can
    // affect only its own workspace, not disclose or replay first actor data.
    const other=await success(requestBroker(callerB,first));assert.notEqual(other,recordId);
    assert.deepEqual(await counts(b),{records:1,receipts:1,proofs:1});
    // Trusted harness exercises corrupt/late internal handoffs directly.
    // It alone has generated peer and broker role inputs; no public route
    // issues a proof. No denied handoff may create a proof, row or receipt.
    const internal=await issue(c,command('fixture-legacy','b'));
    assert.deepEqual(await counts(c),{records:0,receipts:0,proofs:1});
    await fail(requestWriter(legacy,internal),401,'unauthorized');await fail(requestWriter(callerA,internal),401,'unauthorized');
    await fail(requestWriter(unknownPeer,internal),401,'unauthorized');
    await fail(requestWriter(peer,{...internal,workspaceId:b.workspaceId}),403,'authority_denied');
    await fail(requestWriter(peer,{...internal,kind:'fixture-fx'}),403,'authority_denied');
    await fail(requestWriter(peer,{...internal,value:'c'}),403,'authority_denied');
    await fail(requestWriter(peer,{...internal,key:randomUUID()}),403,'authority_denied');
    await fail(requestWriter(peer,{...internal,audience:'wrong-audience'}),400,'invalid_command');
    await fail(requestWriter(peer,{...internal,principalId:c.principalId}),400,'invalid_command');
    await fail(requestWriter(peer,{...internal,proof:randomUUID()+randomUUID()}),403,'authority_denied');
    assert.deepEqual(await counts(c),{records:0,receipts:0,proofs:1});
    const direct=await success(requestWriter(peer,internal));assert.equal(await success(requestWriter(peer,internal)),direct);
    assert.deepEqual(await counts(c),{records:1,receipts:1,proofs:1});
    // An in-flight previously minted proof is denied on current revocation,
    // including a real replay, even after regrant with a new generation.
    const pending=await issue(c,command('fixture-fx','c'));
    await setActive(c,false);
    await fail(requestWriter(peer,pending),403,'authority_denied');await fail(requestWriter(peer,internal),403,'authority_denied');
    await setActive(c,true);
    await fail(requestWriter(peer,pending),403,'authority_denied');
    assert.deepEqual(await counts(c),{records:1,receipts:1,proofs:2});
    const expired=await issue(d,command(),1);await delay(1250);
    await fail(requestWriter(peer,expired),403,'authority_denied');assert.deepEqual(await counts(d),{records:0,receipts:0,proofs:1});
    // Broker cannot mint a new proof for a revoked caller.
    await setActive(a,false);await fail(requestBroker(callerA,first),403,'authority_denied');
    assert.deepEqual(await counts(a),{records:1,receipts:1,proofs:3});
    assert.deepEqual(await counts(e),{records:0,receipts:0,proofs:0});
    assert.deepEqual(await counts(),{records:3,receipts:3,proofs:7});
    assert.deepEqual(await metadata(),before);assert.deepEqual(await migrate(owner),[]);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.users')).rows[0].count,0);
    assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.transactions')).rows[0].count,0);
    assert.equal((await owner.query("SELECT to_regclass('public.foreign_currency_accounts') IS NULL AS absent")).rows[0].absent,true);
  }finally{
    try{await brokerPeer?.stop();}finally{try{await writerPeer?.stop();}finally{await Promise.all([owner.end(),broker.end(),writer.end(),runtime.end()]);}}
  }
});
