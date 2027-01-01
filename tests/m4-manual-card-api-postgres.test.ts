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

test('manual card fixture API requires readiness, authenticated owner and exact confirmation', async () => {
  assert.equal(process.env.CI, 'true');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.ok(['refs/heads/m4-manual-card-statement-api-qualification','refs/heads/m4-manual-card-statement-ui-qualification'].includes(process.env.GITHUB_REF??''));
  if(process.env.GITHUB_REF==='refs/heads/m4-manual-card-statement-ui-qualification')assert.equal(process.env.EXPENSEER_CI_M4_CARD_UI,'1');
  assert.equal(process.env.GITHUB_REF_TYPE, 'branch');
  assert.equal(process.env.EXPENSEER_CI_M4_CARD_FIXTURE,'1');
  assert.equal(process.env.EXPENSEER_CI_M4_CARD_API,'1');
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
        ...(mode==='ordinary'?{}:{manualCardFixtureMode:'synthetic-only'}),hostedIngressToken:ingress});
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
      const email='m4-card-api-'+randomUUID()+'@example.test', password=randomUUID();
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
    const path='/fixture/manual-card-statements',credits='/fixture/manual-card-credits',download='/exports/manual-card-statement-fixture-v1.json';
    const expectError=(response:Awaited<ReturnType<typeof request>>,status:number,code:string)=>{
      assert.equal(response.status,status);assert.equal(response.json.error.code,code);assert.equal(response.headers.get('content-disposition'),null);
    };
    const post=(actor:Actor,path:string,item:unknown,key:string=randomUUID(),extra:Record<string,string>={})=>
      request(path,actor,'POST',item,{'Idempotency-Key':key,...extra});
    try{
      await start('rehearsal');
      const first=await enroll(1),second=await enroll(2),denied=await enroll(3),admin=await enroll(4),debtOwner=await enroll(5),fxOwner=await enroll(6),investmentOwner=await enroll(7);
      const key=randomUUID();
      const draft={accountId:randomUUID(),periodStart:'2026-07-01',periodEnd:'2026-07-31',dueDate:'2026-08-10',
        billedAmount:'100.03',billedPrincipal:'90.02',minimumDueAtIssue:'10.01',confirm:true};
      expectError(await request(path),401,'sign_in_required');expectError(await request(download),401,'sign_in_required');
      expectError(await request(path,first),404,'not_found');expectError(await post(first,path,draft,key),404,'not_found');
      assert.notEqual((await request('/auth/me',first)).json.features?.manualCardFixture,true);
      for(const rel of ['manual-debt-fixture.sql','manual-investment-fixture.sql','manual-card-fixture.sql','release/013_foreign_currency_accounts.up.sql']){
        const ddl=await readFile(new URL('../server/m4/'+rel,import.meta.url),'utf8');await inTransaction(pool,async c=>{await c.query(ddl);});
      }
      assert.deepEqual(await migrate(pool),[]);
      await pool.query('UPDATE public.users SET email=$1 WHERE id=$2',['fixture-denied-'+randomUUID()+'@example.invalid',denied.scope.userId]);
      await pool.query('INSERT INTO public.operational_admins(user_id) VALUES($1)',[admin.scope.userId]);
      assert.notEqual((await request('/auth/me',denied)).json.features?.manualCardFixture,true);
      assert.notEqual((await request('/auth/me',admin)).json.features?.manualCardFixture,true);
      expectError(await request(path,denied),404,'not_found');expectError(await request(download,admin),403,'workspace_required');
      await pool.query(`INSERT INTO expenseer_debt_fixture.debts(workspace_id,owner_user_id,id,label,opening_date,opening_principal_paise)
        VALUES($1,$2,$3,'Fictional debt','2026-08-01',1)`,[debtOwner.scope.workspaceId,debtOwner.scope.userId,randomUUID()]);
      await pool.query(`INSERT INTO expenseer_investment_fixture.holdings(workspace_id,owner_user_id,id,label,acquired_date,historical_cost_paise)
        VALUES($1,$2,$3,'Fictional holding','2026-08-01',1)`,[investmentOwner.scope.workspaceId,investmentOwner.scope.userId,randomUUID()]);
      await pool.query("INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v2')",[fxOwner.scope.workspaceId,fxOwner.scope.userId]);
      await pool.query(`INSERT INTO public.foreign_currency_accounts(workspace_id,owner_user_id,id,name,kind,currency_code,minor_digits,opening_minor)
        VALUES($1,$2,$3,'Fictional FX','cash','USD',2,1)`,[fxOwner.scope.workspaceId,fxOwner.scope.userId,randomUUID()]);
      for(const [actor,code] of [[debtOwner,'debt_export_required'],[investmentOwner,'investment_export_required'],[fxOwner,'currency_export_required']] as const){
        const features=(await request('/auth/me',actor)).json.features;
        assert.notEqual(features?.manualCardFixture,true);assert.notEqual(features?.personalCsv,true);
        expectError(await request(path,actor),422,code);expectError(await post(actor,path,draft,key),422,code);expectError(await request(download,actor),422,code);
      }
      const marker=(await request('/auth/me',first)).json.features;
      assert.equal(marker.manualCardFixture,true);assert.equal(marker.personalCsv,true);
      const empty=await request(path,first);assert.equal(empty.status,200);assert.deepEqual(empty.json.statements,[]);assert.deepEqual(empty.json.projections,[]);
      const card=await post(first,'/accounts',{name:'Fictional INR card',kind:'credit_card',opening:'-75.00'});
      const cash=await post(first,'/accounts',{name:'Fictional INR cash',kind:'cash',opening:'100.00'});
      const otherCard=await post(second,'/accounts',{name:'Fictional second card',kind:'credit_card',opening:'0'});
      assert.equal(card.status,201);assert.equal(cash.status,201);assert.equal(otherCard.status,201);
      const statement={...draft,accountId:card.json.id};
      const before=await request('/dashboard?month=2026-08',first);assert.equal(before.status,200);assert.equal(before.json.netBalancePaise,'2500');
      const firstCsv=await request('/exports/personal.csv',first),otherCsv=await request('/exports/personal.csv',second);
      assert.equal(firstCsv.status,200);assert.equal(otherCsv.status,200);
      expectError(await post(first,path,{...statement,confirm:false},key),400,'invalid_input');
      expectError(await post(first,path,{...statement,workspaceId:second.scope.workspaceId},key),400,'invalid_input');
      expectError(await post(first,path,statement,key,{'X-CSRF-Token':''}),403,'csrf_denied');
      expectError(await post(first,path,statement,key,{Origin:'https://example.invalid'}),403,'origin_denied');
      expectError(await request(path+'?workspaceId='+second.scope.workspaceId,first),400,'invalid_input');
      expectError(await request(download+'?workspaceId='+second.scope.workspaceId,first),400,'invalid_input');
      expectError(await request(path,first,'POST',statement),400,'invalid_input');
      expectError(await post(first,path,{...statement,accountId:cash.json.id}),404,'not_found');
      expectError(await post(first,path,{...statement,accountId:otherCard.json.id}),404,'not_found');
      expectError(await post(second,path,statement),404,'not_found');
      expectError(await post(first,path,{...statement,periodEnd:'2026-02-30'}),400,'invalid_input');
      expectError(await post(first,path,{...statement,dueDate:'2026-07-30'}),400,'invalid_input');
      expectError(await post(first,path,{...statement,billedPrincipal:'100.04'}),400,'invalid_input');
      expectError(await post(first,path,{...statement,periodStart:'9999-01-01',periodEnd:'9999-01-31',dueDate:'9999-02-01'}),400,'invalid_input');
      const opened=await post(first,path,statement,key);assert.equal(opened.status,201);
      assert.deepEqual(opened.json,{id:key,accountId:card.json.id,periodStart:statement.periodStart,periodEnd:statement.periodEnd,dueDate:statement.dueDate,
        billedAmountPaise:'10003',billedPrincipalPaise:'9002',minimumDueAtIssuePaise:'1001'});
      const replay=await post(first,path,statement,key);assert.equal(replay.status,201);assert.deepEqual(replay.json,opened.json);
      expectError(await post(first,path,{...statement,billedAmount:'100.04'},key),409,'idempotency_mismatch');
      expectError(await post(first,path,{...statement,periodStart:'2026-07-31',periodEnd:'2026-08-01'}),409,'card_statement_overlap');
      const secondKey=randomUUID(),secondStatement={...statement,periodStart:'2026-08-01',periodEnd:'2026-08-31',dueDate:'2026-09-10',billedPrincipal:null,minimumDueAtIssue:null};
      const secondOpened=await post(first,path,secondStatement,secondKey);assert.equal(secondOpened.status,201);
      const credit={accountId:card.json.id,statementId:key,creditedDate:'2026-08-01',amountCredited:'40.01',confirm:true},creditKey=randomUUID();
      expectError(await post(first,credits,{...credit,confirm:false},creditKey),400,'invalid_input');
      expectError(await post(second,credits,credit,creditKey),404,'not_found');
      expectError(await post(first,credits,credit,creditKey,{'X-CSRF-Token':''}),403,'csrf_denied');
      expectError(await post(first,credits,{...credit,creditedDate:'2026-07-30'}),400,'invalid_input');
      expectError(await post(first,credits,{...credit,creditedDate:'9999-01-01'}),400,'invalid_input');
      const committed=await post(first,credits,credit,creditKey);assert.equal(committed.status,201);
      const resumed=await post(first,credits,credit,creditKey);assert.equal(resumed.status,201);assert.deepEqual(resumed.json,committed.json);
      assert.deepEqual(resumed.json,{id:creditKey,accountId:card.json.id,statementId:key,creditedDate:credit.creditedDate,amountCreditedPaise:'4001'});
      expectError(await post(first,credits,{...credit,amountCredited:'40.02'},creditKey),409,'idempotency_mismatch');
      expectError(await post(first,credits,{...credit,amountCredited:'60.03'}),409,'card_credit_exceeds_billed');
      const last=await post(first,credits,{...credit,amountCredited:'60.02'});assert.equal(last.status,201);
      const current=(await request('/auth/me',first)).json.features;
      assert.equal(current.manualCardFixture,true);assert.equal(current.manualCardFixtureRecords,true);assert.notEqual(current.personalCsv,true);
      const exported=await request(download,first);assert.equal(exported.status,200);
      assert.equal(exported.headers.get('content-disposition'),'attachment; filename="expenseer-manual-card-statement-fixture-v1.json"');
      assert.equal(exported.headers.get('cache-control'),'no-store');assert.equal(exported.headers.get('x-content-type-options'),'nosniff');
      assert.deepEqual(exported.json,(await request(path,first)).json);
      assert.deepEqual(exported.json.statements.map((h:{id:string})=>h.id).sort(),[key,secondKey].sort());
      assert.deepEqual(exported.json.credits.map((v:{id:string})=>v.id).sort(),[creditKey,last.json.id].sort());
      const projected=exported.json.projections[0];
      assert.equal(projected.actualCardBalanceAvailable,false);assert.equal(projected.lenderPayoffAvailable,false);assert.equal(projected.aggregateAcrossStatementsAvailable,false);
      assert.equal(projected.statements[0].remainingRecordedStatementPaise,'0');assert.equal(projected.statements[0].minimumDueAtIssuePaise,'1001');
      assert.equal(projected.statements[1].remainingRecordedStatementPaise,'10003');assert.equal(projected.statements[1].minimumDueAtIssuePaise,null);
      assert.equal(exported.json.format,'manual-card-statement-fixture-v1');assert.equal(exported.json.fixtureOnly,true);assert.equal(exported.json.completePersonalExport,false);
      assert.ok(!exported.raw.includes(first.scope.userId)&&!exported.raw.includes(first.scope.workspaceId));
      assert.deepEqual((await request(path,second)).json.statements,[]);
      expectError(await request('/exports/personal.csv',first),422,'card_export_required');
      assert.equal((await request('/exports/personal.csv',second)).raw,otherCsv.raw);
      assert.deepEqual((await request('/dashboard?month=2026-08',first)).json,before.json);
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.ledger_entries WHERE workspace_id=$1',[first.scope.workspaceId])).rows[0].count,0);
      await start('rehearsal');
      assert.equal((await request(download,first)).raw,exported.raw);
      assert.deepEqual((await post(first,credits,credit,creditKey)).json,resumed.json);
      assert.deepEqual((await post(first,path,statement,key)).json,opened.json);
      await start('ordinary');
      assert.notEqual((await request('/auth/me',first)).json.features?.manualCardFixture,true);
      expectError(await request(path,first),404,'not_found');expectError(await request(download,first),404,'not_found');
      expectError(await post(first,path,statement,key),404,'not_found');
      expectError(await request('/exports/personal.csv',first),422,'card_export_required');
      await start('hosted');
      assert.notEqual((await request('/auth/me',first)).json.features?.manualCardFixture,true);
      expectError(await request(path,first),404,'not_found');expectError(await request(download,first),404,'not_found');expectError(await post(first,credits,credit,creditKey),404,'not_found');
    }finally{await stop();}
  }finally{await pool.end();}
});
