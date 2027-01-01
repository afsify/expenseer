import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { migrate } from '../server/migrate.ts';
import { migrationNames } from '../server/migration-readiness.ts';
import type { Scope } from '../server/model.ts';

test('manual debt fixture API requires explicit readiness, authenticated owner and confirmation', async () => {
  assert.equal(process.env.CI, 'true');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.ok(['refs/heads/m4-manual-debt-api-qualification','refs/heads/m4-manual-debt-ui-qualification'].includes(process.env.GITHUB_REF??''));
  assert.equal(process.env.GITHUB_REF_TYPE, 'branch');
  assert.equal(process.env.EXPENSEER_CI_M4_DEBT_FIXTURE,'1');
  assert.equal(process.env.EXPENSEER_CI_M4_DEBT_API,'1');
  const url = localDatabaseUrl(process.env.TEST_DATABASE_URL, 'expenseer_test');
  const address = new URL(url);
  assert.equal(address.hostname, '127.0.0.1');
  assert.equal(address.port, '55432');
  assert.equal(address.username, 'expenseer_test');
  assert.match(address.password, /^[A-F0-9]{48}$/);
  const pool = database(url);
  try {
    const identity = await pool.query(`SELECT current_database() AS database,current_user AS role,
      host(inet_server_addr()) AS host,inet_server_port() AS port,
      has_database_privilege(current_user,'expenseer_dev','CONNECT') AS dev_connect,
      (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser`);
    assert.deepEqual(identity.rows,[{database:'expenseer_test',role:'expenseer_test',host:'127.0.0.1',port:55432,dev_connect:false,superuser:false}]);
    const names = await migrationNames();
    assert.equal(names.length, 12);
    assert.deepEqual(await migrate(pool), names);

    const origin='http://127.0.0.1:4173';
    let server: Server | undefined;
    let ingress: string | undefined;
    let phase: 'rehearsal'|'ordinary'|'hosted'='rehearsal';
    async function stop() {
      const current=server;
      if (!current) return;
      server=undefined;
      await new Promise<void>((resolve,reject)=>current.close(error=>error?reject(error):resolve()));
    }
    async function start(mode:'rehearsal'|'ordinary'|'hosted') {
      await stop();
      phase=mode;
      ingress=mode==='hosted'?randomBytes(32).toString('hex'):undefined;
      const app=createApp({pool,origin,localTest:true,enablePersonalCsv:true,enableCategoryReports:true,
        ...(mode==='ordinary'?{}:{manualDebtFixtureMode:'synthetic-only'}),hostedIngressToken:ingress});
      server=await new Promise<Server>((resolve,reject)=>{
        const instance=app.listen(4173,'127.0.0.1',()=>resolve(instance));
        instance.once('error',reject);
      });
    }
    type Actor={cookie:string;csrf:string;scope:Scope};
    async function request(path:string, actor?:Actor, method='GET', body?:unknown,
        extra:Record<string,string>={}) {
      let response: Response, raw: string;
      try {
        // Each request owns its connection. Do not reuse a pooled socket after
        // closing and reopening the in-process server on the same port.
        response=await fetch(origin+'/api/v1'+path,{method,headers:{
          ...(actor?{'Cookie':actor.cookie,'X-CSRF-Token':actor.csrf}:{}),
          ...(method==='GET'?{}:{'Origin':origin,'Content-Type':'application/json'}),
          ...(ingress?{'X-Forwarded-Proto':'https','X-Expenseer-Ingress':ingress}:{}),...extra,
          'Connection':'close',
        },...(body===undefined?{}:{body:JSON.stringify(body)})});
        raw=await response.text();
      } catch (error) {
        const cause=error instanceof Error?error.cause:undefined;
        const code=cause instanceof Error && 'code' in cause?cause.code:undefined;
        const known=['ECONNRESET','ECONNREFUSED','EPIPE','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT'];
        const safe=typeof code==='string'&&known.includes(code)?code:'unknown';
        console.error('M4_HTTP_TRANSPORT phase='+phase+' cause='+safe);
        throw error;
      }
      return {status:response.status,headers:response.headers,raw,
        json:response.headers.get('content-type')?.startsWith('application/json')?JSON.parse(raw):undefined};
    }
    async function enroll(n:number):Promise<Actor> {
      const email='m4-debt-api-'+randomUUID()+'@example.test', password=randomUUID();
      const registered=await request('/auth/register',undefined,'POST',{name:'Fictional API owner '+n,email,password});
      assert.equal(registered.status,202);
      assert.equal(typeof registered.json.localToken,'string');
      const verification=await request('/auth/verify',undefined,'POST',{token:registered.json.localToken});
      assert.equal(verification.status,200);
      const signedIn=await request('/auth/login',undefined,'POST',{email,password});
      assert.equal(signedIn.status,200);
      const cookie=signedIn.headers.get('set-cookie')?.split(';')[0];
      assert.ok(cookie?.startsWith('expenseer_session='));
      const {rows:[scope]}=await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId",m.user_id AS "userId"
        FROM public.memberships m JOIN public.users u ON u.id=m.user_id WHERE u.email=$1`,[email]);
      const actor={cookie:cookie!,csrf:'',scope};
      const me=await request('/auth/me',actor);
      assert.equal(me.status,200);
      assert.equal(typeof me.json.csrfToken,'string');
      actor.csrf=me.json.csrfToken;
      return actor;
    }
    const path='/fixture/manual-debts', repayments='/fixture/manual-debt-repayments',download='/exports/manual-debt-fixture-v1.json';
    const expectError=(response:Awaited<ReturnType<typeof request>>,status:number,code:string)=>{
      assert.equal(response.status,status);assert.equal(response.json.error.code,code);
      assert.equal(response.headers.get('content-disposition'),null);
    };
    const post=(actor:Actor,path:string,item:unknown,key:string=randomUUID(),extra:Record<string,string>={})=>
      request(path,actor,'POST',item,{'Idempotency-Key':key,...extra});
    try{
      await start('rehearsal');
      const first=await enroll(1),second=await enroll(2),denied=await enroll(3),admin=await enroll(4);
      const key=randomUUID(), opening={label:'=Fictional manual principal',openingDate:'2026-08-01',openingPrincipal:'100.03',confirm:true};
      expectError(await request(path),401,'sign_in_required');
      expectError(await request(download),401,'sign_in_required');
      expectError(await request(path,first),404,'not_found');
      expectError(await post(first,path,opening,key),404,'not_found');
      assert.notEqual((await request('/auth/me',first)).json.features?.manualDebtFixture,true);
      const ddl=await readFile(new URL('../server/m4/manual-debt-fixture.sql',import.meta.url),'utf8');
      await inTransaction(pool,async c=>{await c.query(ddl);});
      assert.deepEqual(await migrate(pool),[]);
      await pool.query('UPDATE public.users SET email=$1 WHERE id=$2',['fixture-denied-'+randomUUID()+'@example.invalid',denied.scope.userId]);
      await pool.query('INSERT INTO public.operational_admins(user_id) VALUES($1)',[admin.scope.userId]);
      assert.notEqual((await request('/auth/me',denied)).json.features?.manualDebtFixture,true);
      assert.notEqual((await request('/auth/me',admin)).json.features?.manualDebtFixture,true);
      expectError(await request(path,denied),404,'not_found');
      expectError(await request(download,admin),403,'workspace_required');
      const marker=(await request('/auth/me',first)).json.features;
      assert.equal(marker.manualDebtFixture,true);assert.equal(marker.personalCsv,true);
      const empty=await request(path,first);assert.equal(empty.status,200);assert.deepEqual(empty.json.debts,[]);
      const cash=await post(first,'/accounts',{name:'Fictional INR cash',kind:'cash',opening:'75.00'});
      assert.equal(cash.status,201);
      const before=await request('/dashboard?month=2026-08',first);assert.equal(before.status,200);
      assert.equal(before.json.netBalancePaise,'7500');
      const firstCsv=await request('/exports/personal.csv',first),otherCsv=await request('/exports/personal.csv',second);
      assert.equal(firstCsv.status,200);assert.equal(otherCsv.status,200);
      expectError(await post(first,path,{...opening,confirm:false},key),400,'invalid_input');
      expectError(await post(first,path,{...opening,workspaceId:second.scope.workspaceId},key),400,'invalid_input');
      expectError(await post(first,path,opening,key,{'X-CSRF-Token':''}),403,'csrf_denied');
      expectError(await post(first,path,opening,key,{Origin:'https://example.invalid'}),403,'origin_denied');
      expectError(await request(path+'?workspaceId='+second.scope.workspaceId,first),400,'invalid_input');
      expectError(await request(download+'?workspaceId='+second.scope.workspaceId,first),400,'invalid_input');
      expectError(await request(path,first,'POST',opening),400,'invalid_input');
      const opened=await post(first,path,opening,key);assert.equal(opened.status,201);
      assert.deepEqual(opened.json,{id:key,label:opening.label,openingDate:opening.openingDate,openingPrincipalPaise:'10003'});
      assert.deepEqual((await post(first,path,opening,key)).json,opened.json);
      expectError(await post(first,path,{...opening,openingPrincipal:'101'},key),409,'idempotency_mismatch');
      const record={debtId:key,date:'2026-08-02',principal:'25.01',interestAndFees:'1.02',confirm:true},repaymentKey=randomUUID();
      expectError(await post(first,repayments,{...record,confirm:false},repaymentKey),400,'invalid_input');
      expectError(await post(second,repayments,record,repaymentKey),404,'not_found');
      expectError(await post(first,repayments,record,repaymentKey,{'X-CSRF-Token':''}),403,'csrf_denied');
      // Treat the first response as lost: next request uses exactly the same idempotency key and body.
      const committed=await post(first,repayments,record,repaymentKey);assert.equal(committed.status,201);
      const resumed=await post(first,repayments,record,repaymentKey);assert.equal(resumed.status,201);
      assert.deepEqual(resumed.json,committed.json);
      assert.deepEqual(resumed.json,{id:repaymentKey,debtId:key,date:record.date,principalPaise:'2501',interestAndFeesPaise:'102'});
      expectError(await post(first,repayments,{...record,principal:'25.02'},repaymentKey),409,'idempotency_mismatch');
      expectError(await post(first,repayments,{...record,principal:'75.03'}),422,'debt_fixture_unavailable');
      const current=(await request('/auth/me',first)).json.features;
      assert.equal(current.manualDebtFixture,true);assert.equal(current.manualDebtFixtureRecords,true);assert.notEqual(current.personalCsv,true);
      const exported=await request(download,first);
      assert.equal(exported.status,200);assert.equal(exported.headers.get('content-disposition'),'attachment; filename="expenseer-manual-debt-fixture-v1.json"');
      assert.equal(exported.headers.get('cache-control'),'no-store');assert.equal(exported.headers.get('x-content-type-options'),'nosniff');
      assert.deepEqual(exported.json,(await request(path,first)).json);
      assert.deepEqual(exported.json.debts,[opened.json]);assert.deepEqual(exported.json.repayments,[resumed.json]);
      assert.deepEqual(exported.json.projections,[{currency:'INR',debtId:key,asOf:record.date,openingPrincipalPaise:'10003',
        principalPaidPaise:'2501',interestAndFeesPaidPaise:'102',totalRecordedPaidPaise:'2603',remainingPrincipalPaise:'7502',principalSettled:false,repaymentCount:1}]);
      assert.equal(exported.json.format,'manual-debt-fixture-v1');assert.equal(exported.json.fixtureOnly,true);
      assert.ok(!exported.raw.includes(first.scope.userId)&&!exported.raw.includes(first.scope.workspaceId));
      assert.deepEqual((await request(path,second)).json.debts,[]);
      expectError(await request('/exports/personal.csv',first),422,'debt_export_required');
      assert.equal((await request('/exports/personal.csv',second)).raw,otherCsv.raw);
      assert.deepEqual((await request('/dashboard?month=2026-08',first)).json,before.json);
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.ledger_entries WHERE workspace_id=$1',[first.scope.workspaceId])).rows[0].count,0);
      await start('rehearsal');
      assert.equal((await request(download,first)).raw,exported.raw);
      assert.deepEqual((await post(first,repayments,record,repaymentKey)).json,resumed.json);
      await start('ordinary');
      assert.notEqual((await request('/auth/me',first)).json.features?.manualDebtFixture,true);
      expectError(await request(path,first),404,'not_found');expectError(await request(download,first),404,'not_found');
      expectError(await post(first,path,opening,key),404,'not_found');
      expectError(await request('/exports/personal.csv',first),422,'debt_export_required');
      await start('hosted');
      assert.notEqual((await request('/auth/me',first)).json.features?.manualDebtFixture,true);
      expectError(await request(path,first),404,'not_found');expectError(await request(download,first),404,'not_found');
      expectError(await post(first,repayments,record,repaymentKey),404,'not_found');
    }finally{await stop();}
  }finally{await pool.end();}
});
