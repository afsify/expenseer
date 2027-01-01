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

test('real currency account API requires explicit readiness, authenticated owner and CSRF', async () => {
  assert.equal(process.env.CI, 'true');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.ok(['refs/heads/m4-real-currency-api-qualification','refs/heads/m4-real-currency-ui-qualification'].includes(process.env.GITHUB_REF ?? ''));
  assert.equal(process.env.GITHUB_REF_TYPE, 'branch');
  assert.equal(process.env.EXPENSEER_CI_M4_REAL_CURRENCY_API, '1');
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
        ...(mode==='ordinary'?{}:{realCurrencyReleaseFixture:'synthetic-only'}),hostedIngressToken:ingress});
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
      const email='m4-currency-api-'+randomUUID()+'@example.test', password=randomUUID();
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
    const path='/foreign-accounts', download='/exports/personal-currency-v2.json';
    try {
      await start('rehearsal');
      const first=await enroll(1), second=await enroll(2), denied=await enroll(3), admin=await enroll(4);
      const key=randomUUID(), input={name:'=2+2',kind:'cash',currencyCode:'JPY',openingAmount:'9000000000000000'};
      const post=(actor:Actor,item:unknown,id=key,headers:Record<string,string>={})=>
        request(path,actor,'POST',item,{'Idempotency-Key':id,...headers});
      const expectError=(response:Awaited<ReturnType<typeof request>>,status:number,code:string)=>{
        assert.equal(response.status,status);
        assert.equal(response.json.error.code,code);
        assert.equal(response.headers.get('content-disposition'),null);
      };
      expectError(await request(path),401,'sign_in_required');
      expectError(await request(download),401,'sign_in_required');
      expectError(await request(path,first),404,'not_found');
      assert.notEqual((await request('/auth/me',first)).json.features?.realCurrencyAccounts,true);
      expectError(await request(download,first),404,'not_found');
      expectError(await post(first,input),404,'not_found');
      const up=await readFile(new URL('../server/m4/release/013_foreign_currency_accounts.up.sql',import.meta.url),'utf8');
      await inTransaction(pool,async client=>{await client.query(up);});
      expectError(await request(path,first),404,'not_found');
      expectError(await request(download,first),404,'not_found');
      expectError(await post(first,input),404,'not_found');
      const permit=(actor:Actor)=>pool.query(`INSERT INTO public.foreign_currency_release_permits
        (workspace_id,owner_user_id,export_contract) VALUES ($1,$2,'personal-currency-v2')`,[actor.scope.workspaceId,actor.scope.userId]);
      await permit(first); await permit(second); await permit(admin);
      await pool.query('INSERT INTO public.operational_admins(user_id) VALUES ($1)',[admin.scope.userId]);
      expectError(await request(path,admin),403,'workspace_required');
      expectError(await request(download,admin),403,'workspace_required');
      expectError(await request(path,denied),404,'not_found');
      expectError(await post(denied,input),404,'not_found');
      expectError(await request(download,denied),404,'not_found');
      assert.deepEqual((await request(path,first)).json,{items:[],openingAccountsOnly:true});
      assert.equal((await request('/auth/me',first)).json.features?.realCurrencyAccounts,true);
      assert.notEqual((await request('/auth/me',denied)).json.features?.realCurrencyAccounts,true);
      // Existing INR API remains usable and its full nonempty snapshot is preserved.
      const cash=await request('/accounts',first,'POST',{name:'Fictional INR account',kind:'cash',opening:'75.00'},{'Idempotency-Key':randomUUID()});
      assert.equal(cash.status,201);
      const category=await request('/categories',first,'POST',{name:'Fictional INR expense',kind:'expense'},{'Idempotency-Key':randomUUID()});
      assert.equal(category.status,201);
      const expense=await request('/transactions',first,'POST',{kind:'expense',accountId:cash.json.id,categoryId:category.json.id,
        amount:'2.05',occurredAt:'2026-08-01T00:00:00+05:30',notes:'Fictional INR expense'},{'Idempotency-Key':randomUUID()});
      assert.equal(expense.status,201);
      const emptyExport=await request(download,first);
      assert.equal(emptyExport.status,200);
      assert.equal(emptyExport.headers.get('content-disposition'),'attachment; filename="expenseer-personal-currency-v2.json"');
      assert.equal(emptyExport.headers.get('cache-control'),'no-store');
      assert.equal(emptyExport.headers.get('x-content-type-options'),'nosniff');
      assert.deepEqual(emptyExport.json.foreignOpeningAccounts,[]);
      assert.equal(emptyExport.json.inrLedger.accounts[0].balanceMinor,'7295');
      assert.equal(emptyExport.json.inrLedger.transactions[0].amountMinor,'205');
      assert.equal(emptyExport.json.format,'personal-currency-v2');
      const firstCsv=(await request('/exports/personal.csv',first)).raw;
      const secondCsv=(await request('/exports/personal.csv',second)).raw;
      const before=await request('/dashboard?month=2026-08',first);
      const report=await request('/reports/categories?from=2026-08-01T00%3A00%3A00%2B05%3A30&to=2026-09-01T00%3A00%3A00%2B05%3A30',first);
      assert.equal(before.status,200); assert.equal(report.status,200);
      expectError(await post(first,input,key,{'X-CSRF-Token':''}),403,'csrf_denied');
      expectError(await post(first,input,key,{'Origin':'https://example.test'}),403,'origin_denied');
      expectError(await request(path,first,'POST',input),400,'invalid_input');
      expectError(await post(first,{...input,id:randomUUID()}),400,'invalid_input');
      expectError(await post(first,{...input,workspaceId:second.scope.workspaceId}),400,'invalid_input');
      expectError(await post(first,{...input,currencyCode:'INR'}),400,'invalid_input');
      expectError(await post(first,{...input,openingAmount:'1.01'}),400,'invalid_input');
      expectError(await request(path+'?workspaceId='+second.scope.workspaceId,first),400,'invalid_input');
      expectError(await request(download+'?workspaceId='+second.scope.workspaceId,first),400,'invalid_input');
      assert.deepEqual((await request(path,first)).json.items,[]);
      assert.equal((await request('/exports/personal.csv',first)).raw,firstCsv);

      const [created,replay]=await Promise.all([post(first,input),post(first,input)]);
      assert.equal(created.status,201); assert.equal(replay.status,201); assert.deepEqual(created.json,replay.json);
      const expected={id:key,name:'=2+2',kind:'cash',currencyCode:'JPY',minorDigits:0,
        openingMinor:'9000000000000000',openingAmount:'9000000000000000',version:1,archivedAt:null};
      assert.deepEqual(created.json,expected);
      expectError(await post(first,{...input,openingAmount:'1'}),409,'idempotency_mismatch');
      expectError(await post(first,input,randomUUID()),409,'name_in_use');
      assert.deepEqual((await request(path,first)).json,{items:[expected],openingAccountsOnly:true});
      assert.deepEqual((await request(path+'/'+key,first)).json,expected);
      expectError(await request(path+'/'+key,second),404,'not_found');
      assert.deepEqual((await request(path,second)).json.items,[]);
      assert.equal((await request('/exports/personal.csv',second)).raw,secondCsv);
      expectError(await request('/exports/personal.csv',first),422,'currency_export_required');
      const json=await request(download,first);
      assert.equal(json.status,200);
      assert.equal(json.headers.get('content-disposition'),'attachment; filename="expenseer-personal-currency-v2.json"');
      assert.equal(json.headers.get('cache-control'),'no-store');
      assert.equal(json.raw,(await request(download,first)).raw);
      assert.deepEqual(json.json.inrLedger,emptyExport.json.inrLedger);
      const {createdAt,...foreign}=json.json.foreignOpeningAccounts[0];
      assert.equal(new Date(createdAt).toISOString(),createdAt);
      assert.deepEqual(foreign,{id:key,name:'=2+2',kind:'cash',currencyCode:'JPY',minorDigits:0,
        openingMinor:'9000000000000000',version:1,archivedAt:null});
      const kwdId=randomUUID();
      const kwd=await post(second,{name:'Fictional KWD',kind:'cash',currencyCode:'KWD',openingAmount:'-0.001'},kwdId);
      assert.equal(kwd.status,201);
      assert.equal(kwd.json.openingMinor,'-1');
      assert.equal(kwd.json.minorDigits,3);
      assert.equal((await request(download,second)).json.foreignOpeningAccounts[0].id,kwdId);
      assert.ok(!json.raw.includes(kwdId)&&!json.raw.includes(first.scope.workspaceId)&&!json.raw.includes(first.scope.userId));
      expectError(await request(path+'/'+kwdId,first),404,'not_found');
      assert.deepEqual((await request('/dashboard?month=2026-08',first)).json,before.json);
      assert.deepEqual((await request('/reports/categories?from=2026-08-01T00%3A00%3A00%2B05%3A30&to=2026-09-01T00%3A00%3A00%2B05%3A30',first)).json,report.json);

      // Oversized legacy scope: create must fail inside its own transaction and
      // roll the new row back. This is a synthetic fixture, not a production operation.
      await pool.query(`INSERT INTO public.categories(workspace_id,id,name,kind)
        SELECT $1,gen_random_uuid(),'Fictional bounded '||n,'expense' FROM generate_series(1,1001) n`,[second.scope.workspaceId]);
      const rejected=randomUUID();
      expectError(await post(second,{name:'Fictional rejected USD',kind:'cash',currencyCode:'USD',openingAmount:'1.00'},rejected),422,'currency_export_unavailable');
      expectError(await request(path+'/'+rejected,second),404,'not_found');
      expectError(await request(download,second),422,'currency_export_unavailable');
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.foreign_currency_accounts WHERE workspace_id=$1',[second.scope.workspaceId])).rows[0].count,1);

      // Same persisted records, identity and CI environment, but the explicit
      // option is absent in ordinary app startup. Hosted ingress is also excluded.
      for (const mode of ['ordinary','hosted'] as const) {
        await start(mode);
        const identity=await request('/auth/me',first);
        assert.equal(identity.status,200);
        assert.notEqual(identity.json.features?.realCurrencyAccounts,true);
        expectError(await request(path,first),404,'not_found');
        expectError(await request(path+'/'+key,first),404,'not_found');
        expectError(await post(first,input),404,'not_found');
        expectError(await request(download,first),404,'not_found');
      }
    } finally { await stop(); }
  } finally { await pool.end(); }
});
