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

test('manual investment fixture API requires readiness, authenticated owner and exact confirmation', async () => {
  assert.equal(process.env.CI, 'true');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.ok(['refs/heads/m4-manual-investment-api-qualification','refs/heads/m4-manual-investment-ui-qualification'].includes(process.env.GITHUB_REF??''));
  assert.equal(process.env.GITHUB_REF_TYPE, 'branch');
  assert.equal(process.env.EXPENSEER_CI_M4_INVESTMENT_FIXTURE,'1');
  assert.equal(process.env.EXPENSEER_CI_M4_INVESTMENT_API,'1');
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
        ...(mode==='ordinary'?{}:{manualInvestmentFixtureMode:'synthetic-only'}),hostedIngressToken:ingress});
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
      const email='m4-investment-api-'+randomUUID()+'@example.test', password=randomUUID();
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
    const path='/fixture/manual-investments',values='/fixture/manual-investment-valuations',download='/exports/manual-investment-fixture-v1.json';
    const expectError=(response:Awaited<ReturnType<typeof request>>,status:number,code:string)=>{
      assert.equal(response.status,status);assert.equal(response.json.error.code,code);assert.equal(response.headers.get('content-disposition'),null);
    };
    const post=(actor:Actor,path:string,item:unknown,key:string=randomUUID(),extra:Record<string,string>={})=>
      request(path,actor,'POST',item,{'Idempotency-Key':key,...extra});
    try{
      await start('rehearsal');
      const first=await enroll(1),second=await enroll(2),denied=await enroll(3),admin=await enroll(4),debtOwner=await enroll(5),fxOwner=await enroll(6);
      const key=randomUUID(),opening={label:'=Fictional manual holding',acquiredDate:'2026-08-01',historicalCost:'100.03',confirm:true};
      expectError(await request(path),401,'sign_in_required');expectError(await request(download),401,'sign_in_required');
      expectError(await request(path,first),404,'not_found');expectError(await post(first,path,opening,key),404,'not_found');
      assert.notEqual((await request('/auth/me',first)).json.features?.manualInvestmentFixture,true);
      for(const rel of ['manual-debt-fixture.sql','manual-investment-fixture.sql','release/013_foreign_currency_accounts.up.sql']){
        const ddl=await readFile(new URL('../server/m4/'+rel,import.meta.url),'utf8');
        await inTransaction(pool,async c=>{await c.query(ddl);});
      }
      assert.deepEqual(await migrate(pool),[]);
      await pool.query('UPDATE public.users SET email=$1 WHERE id=$2',['fixture-denied-'+randomUUID()+'@example.invalid',denied.scope.userId]);
      await pool.query('INSERT INTO public.operational_admins(user_id) VALUES($1)',[admin.scope.userId]);
      assert.notEqual((await request('/auth/me',denied)).json.features?.manualInvestmentFixture,true);
      assert.notEqual((await request('/auth/me',admin)).json.features?.manualInvestmentFixture,true);
      expectError(await request(path,denied),404,'not_found');expectError(await request(download,admin),403,'workspace_required');
      // Other already-recorded standalone domains are unavailable, not silently omitted.
      await pool.query(`INSERT INTO expenseer_debt_fixture.debts(workspace_id,owner_user_id,id,label,opening_date,opening_principal_paise)
        VALUES($1,$2,$3,'Fictional debt','2026-08-01',1)`,[debtOwner.scope.workspaceId,debtOwner.scope.userId,randomUUID()]);
      await pool.query("INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v2')",[fxOwner.scope.workspaceId,fxOwner.scope.userId]);
      await pool.query(`INSERT INTO public.foreign_currency_accounts(workspace_id,owner_user_id,id,name,kind,currency_code,minor_digits,opening_minor)
        VALUES($1,$2,$3,'Fictional FX','cash','USD',2,1)`,[fxOwner.scope.workspaceId,fxOwner.scope.userId,randomUUID()]);
      for(const [actor,code] of [[debtOwner,'debt_export_required'],[fxOwner,'currency_export_required']] as const){
        const features=(await request('/auth/me',actor)).json.features;
        assert.notEqual(features?.manualInvestmentFixture,true);assert.notEqual(features?.personalCsv,true);
        expectError(await request(path,actor),422,code);expectError(await post(actor,path,opening,key),422,code);
        expectError(await request(download,actor),422,code);
      }
      const marker=(await request('/auth/me',first)).json.features;
      assert.equal(marker.manualInvestmentFixture,true);assert.equal(marker.personalCsv,true);
      const empty=await request(path,first);assert.equal(empty.status,200);assert.deepEqual(empty.json.holdings,[]);assert.equal(empty.json.latestRecordedSnapshot,null);
      const cash=await post(first,'/accounts',{name:'Fictional INR cash',kind:'cash',opening:'75.00'});assert.equal(cash.status,201);
      const before=await request('/dashboard?month=2026-08',first);assert.equal(before.status,200);assert.equal(before.json.netBalancePaise,'7500');
      const firstCsv=await request('/exports/personal.csv',first),otherCsv=await request('/exports/personal.csv',second);
      assert.equal(firstCsv.status,200);assert.equal(otherCsv.status,200);
      expectError(await post(first,path,{...opening,confirm:false},key),400,'invalid_input');
      expectError(await post(first,path,{...opening,workspaceId:second.scope.workspaceId},key),400,'invalid_input');
      expectError(await post(first,path,opening,key,{'X-CSRF-Token':''}),403,'csrf_denied');
      expectError(await post(first,path,opening,key,{Origin:'https://example.invalid'}),403,'origin_denied');
      expectError(await request(path+'?workspaceId='+second.scope.workspaceId,first),400,'invalid_input');
      expectError(await request(download+'?workspaceId='+second.scope.workspaceId,first),400,'invalid_input');
      expectError(await request(path,first,'POST',opening),400,'invalid_input');
      expectError(await request(path+'/as-of?asOf=2026-02-30',first),400,'invalid_input');
      expectError(await request(path+'/as-of?asOf=2026-08-01&workspaceId='+second.scope.workspaceId,first),400,'invalid_input');
      const opened=await post(first,path,opening,key);assert.equal(opened.status,201);
      assert.deepEqual(opened.json,{id:key,label:opening.label,acquiredDate:opening.acquiredDate,historicalCostPaise:'10003'});
      assert.deepEqual((await post(first,path,opening,key)).json,opened.json);
      expectError(await post(first,path,{...opening,historicalCost:'101'},key),409,'idempotency_mismatch');
      const secondKey=randomUUID(),otherOpening={...opening,label:'Fictional second holding',historicalCost:'50.01'};
      const secondOpened=await post(first,path,otherOpening,secondKey);assert.equal(secondOpened.status,201);
      const record={holdingId:key,date:'2026-08-02',recordedValue:'120.02',confirm:true},valueKey=randomUUID();
      expectError(await post(first,values,{...record,confirm:false},valueKey),400,'invalid_input');
      expectError(await post(second,values,record,valueKey),404,'not_found');
      expectError(await post(first,values,record,valueKey,{'X-CSRF-Token':''}),403,'csrf_denied');
      const committed=await post(first,values,record,valueKey);assert.equal(committed.status,201);
      const resumed=await post(first,values,record,valueKey);assert.equal(resumed.status,201);assert.deepEqual(resumed.json,committed.json);
      assert.deepEqual(resumed.json,{id:valueKey,holdingId:key,date:record.date,recordedValuePaise:'12002'});
      expectError(await post(first,values,{...record,recordedValue:'120.03'},valueKey),409,'idempotency_mismatch');
      expectError(await post(first,values,record),409,'valuation_date_exists');
      const historical=await request(path+'/as-of?asOf=2026-08-02',first);
      assert.equal(historical.status,200);assert.equal(historical.json.missingValuationCount,1);assert.equal(historical.json.totalRecordedValuePaise,null);
      const zero=await post(first,values,{holdingId:secondKey,date:'2026-08-03',recordedValue:'0.00',confirm:true});
      assert.equal(zero.status,201);assert.equal(zero.json.recordedValuePaise,'0');
      const latest=await request(path+'/as-of?asOf=2026-08-03',first);
      assert.equal(latest.status,200);assert.equal(latest.json.totalHistoricalCostPaise,'15004');
      assert.equal(latest.json.totalRecordedValuePaise,'12002');assert.equal(latest.json.differenceFromHistoricalCostPaise,'-3002');
      assert.equal(latest.json.completeForSuppliedHoldings,true);
      expectError(await post(first,values,{holdingId:secondKey,date:'2026-08-04',recordedValue:'90000000000000.00',confirm:true}),422,'investment_fixture_unavailable');
      const current=(await request('/auth/me',first)).json.features;
      assert.equal(current.manualInvestmentFixture,true);assert.equal(current.manualInvestmentFixtureRecords,true);assert.notEqual(current.personalCsv,true);
      const exported=await request(download,first);assert.equal(exported.status,200);
      assert.equal(exported.headers.get('content-disposition'),'attachment; filename="expenseer-manual-investment-fixture-v1.json"');
      assert.equal(exported.headers.get('cache-control'),'no-store');assert.equal(exported.headers.get('x-content-type-options'),'nosniff');
      assert.deepEqual(exported.json,(await request(path,first)).json);
      assert.deepEqual(exported.json.holdings.map((h:{id:string})=>h.id).sort(),[key,secondKey].sort());
      assert.deepEqual(exported.json.valuations.map((v:{id:string})=>v.id).sort(),[valueKey,zero.json.id].sort());
      assert.deepEqual(exported.json.latestRecordedSnapshot,latest.json);assert.equal(exported.json.format,'manual-investment-fixture-v1');assert.equal(exported.json.fixtureOnly,true);
      assert.ok(!exported.raw.includes(first.scope.userId)&&!exported.raw.includes(first.scope.workspaceId));
      assert.deepEqual((await request(path,second)).json.holdings,[]);
      expectError(await request('/exports/personal.csv',first),422,'investment_export_required');
      assert.equal((await request('/exports/personal.csv',second)).raw,otherCsv.raw);
      assert.deepEqual((await request('/dashboard?month=2026-08',first)).json,before.json);
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.ledger_entries WHERE workspace_id=$1',[first.scope.workspaceId])).rows[0].count,0);
      await start('rehearsal');
      assert.equal((await request(download,first)).raw,exported.raw);
      assert.deepEqual((await post(first,values,record,valueKey)).json,resumed.json);
      await start('ordinary');
      assert.notEqual((await request('/auth/me',first)).json.features?.manualInvestmentFixture,true);
      expectError(await request(path,first),404,'not_found');expectError(await request(download,first),404,'not_found');
      expectError(await request(path+'/as-of?asOf=2026-08-03',first),404,'not_found');
      expectError(await post(first,path,opening,key),404,'not_found');
      expectError(await request('/exports/personal.csv',first),422,'investment_export_required');
      await start('hosted');
      assert.notEqual((await request('/auth/me',first)).json.features?.manualInvestmentFixture,true);
      expectError(await request(path,first),404,'not_found');expectError(await request(download,first),404,'not_found');expectError(await post(first,values,record,valueKey),404,'not_found');
    }finally{await stop();}
  }finally{await pool.end();}
});
