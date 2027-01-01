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

test('real paired currency API requires owner, explicit manual confirmation and v3 export', async () => {
  assert.equal(process.env.CI, 'true');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.ok(['refs/heads/m4-real-currency-transfer-api-qualification','refs/heads/m4-real-currency-transfer-ui-qualification','refs/heads/m4-real-currency-v3-admission-qualification','refs/heads/m4-currency-ledger-admission-qualification'].includes(process.env.GITHUB_REF ?? ''));
  assert.equal(process.env.GITHUB_REF_TYPE, 'branch');
  assert.equal(process.env.EXPENSEER_CI_M4_REAL_CURRENCY_API, '1');
  assert.equal(process.env.EXPENSEER_CI_M4_REAL_TRANSFER_API, '1');
  const admission = ['refs/heads/m4-real-currency-v3-admission-qualification','refs/heads/m4-currency-ledger-admission-qualification'].includes(process.env.GITHUB_REF ?? '');
  const ledgerAdmission=process.env.GITHUB_REF==='refs/heads/m4-currency-ledger-admission-qualification';
  if(admission) assert.equal(process.env.EXPENSEER_CI_M4_V3_ACCOUNT_ADMISSION,'1');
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
    let phase: 'rehearsal'|'account-only'|'ordinary'|'hosted'='rehearsal';
    async function stop() {
      const current=server;
      if (!current) return;
      server=undefined;
      await new Promise<void>((resolve,reject)=>current.close(error=>error?reject(error):resolve()));
    }
    async function start(mode:'rehearsal'|'account-only'|'ordinary'|'hosted') {
      await stop();
      phase=mode;
      ingress=mode==='hosted'?randomBytes(32).toString('hex'):undefined;
      const app=createApp({pool,origin,localTest:true,enablePersonalCsv:true,enableCategoryReports:true,
        ...(mode==='ordinary'?{}:{realCurrencyReleaseFixture:'synthetic-only'}),
        ...(mode==='rehearsal'||mode==='hosted'?{realCurrencyTransferReleaseFixture:'synthetic-only'}:{}),hostedIngressToken:ingress});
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
      const email='m4-real-pair-api-'+randomUUID()+'@example.test', password=randomUUID();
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
    const path='/foreign-transfers',quotePath=path+'/quote',v2='/exports/personal-currency-v2.json',v3='/exports/personal-currency-v3.json';
    const accounts='/foreign-accounts',accountsV3='/foreign-accounts-v3';
    const expectError=(response:Awaited<ReturnType<typeof request>>,status:number,code:string)=>{
      assert.equal(response.status,status);assert.equal(response.json.error.code,code);
      assert.equal(response.headers.get('content-disposition'),null);
    };
    const features=async(actor:Actor)=>(await request('/auth/me',actor)).json.features??{};
    const post=(actor:Actor,route:string,body:unknown,key=randomUUID(),extra:Record<string,string>={})=>
      request(route,actor,'POST',body,{'Idempotency-Key':key,...extra});
    const quote=(actor:Actor,body:unknown,extra:Record<string,string>={})=>request(quotePath,actor,'POST',body,extra);
    const apply=async(filename:string)=>inTransaction(pool,async client=>{
      await client.query(await readFile(new URL('../server/m4/release/'+filename,import.meta.url),'utf8'));
    });
    try {
      await start('rehearsal');
      const first=await enroll(1), second=await enroll(2), denied=await enroll(3), admin=await enroll(4);
      const emptyQuote={sourceId:randomUUID(),targetId:randomUUID(),sourceAmount:'1.00',rateTargetMajorPerSourceMajor:'1'};
      const emptyRecord={...emptyQuote,confirmedTargetAmount:'1.00',occurredAt:'2026-08-01T00:00:00+05:30'};
      expectError(await request(path),401,'sign_in_required');
      if(admission) expectError(await request(accountsV3,undefined,'POST',{name:'Fictional denied',kind:'cash',currencyCode:'USD',openingAmount:'1.00'}),401,'sign_in_required');
      expectError(await request(v3),401,'sign_in_required');
      expectError(await request(path,first),404,'not_found');
      expectError(await quote(first,emptyQuote),404,'not_found');
      expectError(await post(first,path,emptyRecord),404,'not_found');
      expectError(await request(v3,first),404,'not_found');
      assert.notEqual((await features(first)).realCurrencyTransferRecords,true);
      if(admission) expectError(await post(first,accountsV3,{name:'Fictional denied',kind:'cash',currencyCode:'EUR',openingAmount:'1.00'}),404,'not_found');
      await apply('013_foreign_currency_accounts.up.sql');
      const v2Permit=(actor:Actor)=>pool.query(`INSERT INTO public.foreign_currency_release_permits
        (workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v2')`,[actor.scope.workspaceId,actor.scope.userId]);
      for(const actor of [first,second,denied,admin]) await v2Permit(actor);
      assert.equal((await features(first)).realCurrencyAccounts,true);
      expectError(await quote(first,emptyQuote),404,'not_found');
      expectError(await request(v3,first),404,'not_found');

      const cash=await post(first,'/accounts',{name:'Fictional INR account',kind:'cash',opening:'75.00'});
      const category=await post(first,'/categories',{name:'Fictional INR expense',kind:'expense'});
      assert.equal(cash.status,201);assert.equal(category.status,201);
      const expense=await post(first,'/transactions',{kind:'expense',accountId:cash.json.id,categoryId:category.json.id,amount:'2.05',
        occurredAt:'2026-08-01T00:00:00+05:30',notes:'Fictional INR expense'});
      assert.equal(expense.status,201);
      const oldCsv=await request('/exports/personal.csv',first);assert.equal(oldCsv.status,200);
      const before=await request('/dashboard?month=2026-08',first);
      const reportPath='/reports/categories?from=2026-08-01T00%3A00%3A00%2B05%3A30&to=2026-09-01T00%3A00%3A00%2B05%3A30';
      const report=await request(reportPath,first);
      assert.equal(before.status,200);assert.equal(before.json.netBalancePaise,'7295');assert.equal(report.status,200);
      const create=async(actor:Actor,name:string,currencyCode:string,openingAmount:string)=>{
        const result=await post(actor,accounts,{name,kind:'cash',currencyCode,openingAmount});
        assert.equal(result.status,201);return result.json;
      };
      const usd=await create(first,'=2+2','USD','100.00'),kwd=await create(first,'Fictional KWD','KWD','-0.001');
      const jpy=await create(first,'Fictional exact JPY','JPY','9000000000000000');
      const same=await create(first,'Fictional other USD','USD','0.00');
      const otherUsd=await create(second,'Fictional second USD','USD','12.00');
      const otherKwd=await create(second,'Fictional second KWD','KWD','0.000');
      const v2Before=await request(v2,first),otherV2=await request(v2,second);
      assert.equal(v2Before.status,200);assert.equal(otherV2.status,200);
      assert.equal(v2Before.json.format,'personal-currency-v2');
      assert.equal(v2Before.json.foreignOpeningAccounts.length,4);
      await apply('014_foreign_currency_transfers.up.sql');
      assert.equal((await request(v2,first)).raw,v2Before.raw);
      assert.equal((await features(first)).realCurrencyAccounts,true);
      assert.notEqual((await features(first)).realCurrencyTransferRecords,true);
      expectError(await request(v3,first),404,'not_found');
      expectError(await request(path,first),404,'not_found');
      expectError(await quote(first,emptyQuote),404,'not_found');
      expectError(await post(first,path,emptyRecord),404,'not_found');

      const v3Permit=(actor:Actor)=>pool.query(`INSERT INTO public.foreign_currency_transfer_release_permits
        (workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v3')`,[actor.scope.workspaceId,actor.scope.userId]);
      for(const actor of [first,second,admin]) await v3Permit(actor);
      await pool.query('INSERT INTO public.operational_admins(user_id) VALUES ($1)',[admin.scope.userId]);
      // Account-only configuration cannot expose pair APIs even with 014/permits.
      await start('account-only');
      assert.equal((await features(first)).realCurrencyAccounts,true);
      assert.notEqual((await features(first)).realCurrencyTransferRecords,true);
      expectError(await request(path,first),404,'not_found');
      expectError(await quote(first,emptyQuote),404,'not_found');
      expectError(await post(first,path,emptyRecord),404,'not_found');
      expectError(await request(v3,first),404,'not_found');
      await start('rehearsal');
      const marker=await features(first);
      assert.equal(marker.realCurrencyTransferRecords,true);assert.equal(marker.realCurrencyExportV3,true);
      assert.equal(marker.realCurrencyAccountAdmissionV3===true,admission);
      assert.notEqual(marker.realCurrencyAccounts,true);assert.notEqual(marker.personalCsv,true);assert.notEqual(marker.personalXlsx,true);
      assert.equal((await features(denied)).realCurrencyAccounts,true);
      assert.notEqual((await features(denied)).realCurrencyTransferRecords,true);
      assert.notEqual((await features(denied)).realCurrencyExportV3,true);
      expectError(await request(path,denied),404,'not_found');
      expectError(await quote(denied,emptyQuote),404,'not_found');
      expectError(await post(denied,path,emptyRecord),404,'not_found');
      expectError(await request(v3,denied),404,'not_found');
      expectError(await request(path,admin),403,'workspace_required');
      expectError(await request(v3,admin),403,'workspace_required');
      const initial=await request(v3,first);
      assert.equal(initial.status,200);assert.equal(initial.json.format,'personal-currency-v3');
      assert.deepEqual(initial.json.foreignTransferRecords,[]);
      assert.deepEqual(initial.json.inrLedger,v2Before.json.inrLedger);
      assert.equal((await request(v2,first)).raw,v2Before.raw);

      const input={sourceId:usd.id,targetId:kwd.id,sourceAmount:'12.05',rateTargetMajorPerSourceMajor:'0.125'};
      expectError(await quote(first,input,{'X-CSRF-Token':''}),403,'csrf_denied');
      expectError(await quote(first,input,{'Origin':'https://example.test'}),403,'origin_denied');
      expectError(await quote(first,{...input,ownerId:second.scope.userId}),400,'invalid_input');
      expectError(await quote(first,{...input,targetId:otherKwd.id}),404,'not_found');
      expectError(await quote(first,{...input,targetId:cash.json.id}),404,'not_found');
      expectError(await quote(first,{...input,targetId:same.id}),400,'currency_mismatch');
      expectError(await quote(first,{...input,sourceAmount:'-1'}),400,'invalid_fx_quote');
      expectError(await quote(first,{...input,rateTargetMajorPerSourceMajor:'0'}),400,'invalid_fx_quote');
      expectError(await request(path+'?workspaceId='+second.scope.workspaceId,first),400,'invalid_input');
      expectError(await request(v3+'?workspaceId='+second.scope.workspaceId,first),400,'invalid_input');
      const preview=await quote(first,input);
      assert.equal(preview.status,200);
      assert.deepEqual(preview.json,{sourceMinor:'1205',targetMinor:'1506',sourceAmount:'12.05',targetAmount:'1.506',
        sourceDigits:2,targetDigits:3,rateTargetMajorPerSourceMajor:'0.125',rounded:true,
        sourceId:usd.id,targetId:kwd.id,sourceCurrency:'USD',targetCurrency:'KWD',previewOnly:true});
      assert.deepEqual((await request(path,first)).json.items,[]);
      assert.equal((await request(v2,first)).raw,v2Before.raw);
      const key=randomUUID(),record={...input,confirmedTargetAmount:preview.json.targetAmount,occurredAt:'2026-08-01T00:00:00+05:30'};
      expectError(await request(path,first,'POST',record),400,'invalid_input');
      expectError(await post(first,path,{...record,id:key}),400,'invalid_input');
      expectError(await post(first,path,{...record,workspaceId:second.scope.workspaceId}),400,'invalid_input');
      expectError(await post(first,path,record,key,{'X-CSRF-Token':''}),403,'csrf_denied');
      expectError(await post(first,path,record,key,{'Origin':'https://example.test'}),403,'origin_denied');
      expectError(await post(first,path,{...record,confirmedTargetAmount:'1.507'},key),400,'invalid_fx_quote');
      assert.deepEqual((await request(path,first)).json.items,[]);
      const [created,replay]=await Promise.all([post(first,path,record,key),post(first,path,record,key)]);
      assert.equal(created.status,201);assert.equal(replay.status,201);assert.deepEqual(created.json,replay.json);
      const {recordedAt,...receipt}=created.json;
      assert.equal(new Date(recordedAt).toISOString(),recordedAt);
      assert.deepEqual(receipt,{id:key,sourceId:usd.id,targetId:kwd.id,sourceCurrency:'USD',targetCurrency:'KWD',
        sourceDigits:2,targetDigits:3,debitMinor:'-1205',creditMinor:'1506',rateTargetMajorPerSourceMajor:'0.125',rounded:true,
        occurredAt:'2026-07-31T18:30:00.000Z'});
      expectError(await post(first,path,{...record,rateTargetMajorPerSourceMajor:'0.126',confirmedTargetAmount:'1.518'},key),409,'idempotency_mismatch');
      assert.deepEqual((await request(path+'/'+key,first)).json,created.json);
      expectError(await request(path+'/'+key,second),404,'not_found');
      assert.deepEqual((await request(path,second)).json.items,[]);
      assert.equal((await request(v2,second)).raw,otherV2.raw);
      expectError(await request(v2,first),422,'currency_v3_export_required');
      expectError(await post(first,accounts,{name:'Fictional held EUR',kind:'cash',currencyCode:'EUR',openingAmount:'1.00'}),422,'currency_v3_export_required');
      assert.equal((await request(accounts,first)).json.items.length,4);
      expectError(await request('/exports/personal.csv',first),422,'currency_export_required');

      const tiePreview=await quote(first,{sourceId:jpy.id,targetId:usd.id,sourceAmount:'1',rateTargetMajorPerSourceMajor:'0.005'});
      assert.equal(tiePreview.status,200);assert.equal(tiePreview.json.targetMinor,'1');assert.equal(tiePreview.json.rounded,true);
      const tie=await post(first,path,{sourceId:jpy.id,targetId:usd.id,sourceAmount:'1',rateTargetMajorPerSourceMajor:'0.005',
        confirmedTargetAmount:'0.01',occurredAt:record.occurredAt});
      assert.equal(tie.status,201);assert.equal(tie.json.creditMinor,'1');
      const overview=await request(path,first),download=await request(v3,first);
      assert.equal(overview.status,200);assert.equal(download.status,200);
      assert.equal(download.headers.get('content-disposition'),'attachment; filename="expenseer-personal-currency-v3.json"');
      assert.equal(download.headers.get('cache-control'),'no-store');
      assert.equal(download.headers.get('x-content-type-options'),'nosniff');
      assert.equal(download.json.format,'personal-currency-v3');
      assert.deepEqual(Object.keys(download.json),['format','inrLedger','foreignOpeningAccounts','foreignTransferRecords','foreignAccountProjections']);
      assert.deepEqual(download.json.inrLedger,v2Before.json.inrLedger);assert.deepEqual(download.json.foreignOpeningAccounts,v2Before.json.foreignOpeningAccounts);
      const expectedRecords=[created.json,tie.json].sort((a,b)=>a.id.localeCompare(b.id));
      assert.deepEqual(overview.json.items,expectedRecords);assert.deepEqual(download.json.foreignTransferRecords,expectedRecords);
      assert.deepEqual(overview.json.projections,download.json.foreignAccountProjections);
      const projection=(id:string)=>overview.json.projections.find((row:{accountId:string})=>row.accountId===id);
      assert.deepEqual(projection(usd.id),{accountId:usd.id,currencyCode:'USD',minorDigits:2,openingMinor:'10000',transferDeltaMinor:'-1204',projectedMinor:'8796'});
      assert.deepEqual(projection(kwd.id),{accountId:kwd.id,currencyCode:'KWD',minorDigits:3,openingMinor:'-1',transferDeltaMinor:'1506',projectedMinor:'1505'});
      assert.equal(projection(jpy.id).projectedMinor,'8999999999999999');
      assert.equal(download.raw,(await request(v3,first)).raw);
      assert.ok(!download.raw.includes(first.scope.workspaceId)&&!download.raw.includes(first.scope.userId)&&!download.raw.includes(otherUsd.id));

      const otherRecord={sourceId:otherUsd.id,targetId:otherKwd.id,sourceAmount:'1.00',confirmedTargetAmount:'1.000',
        rateTargetMajorPerSourceMajor:'1',occurredAt:record.occurredAt};
      const other=await post(second,path,otherRecord,key);
      assert.equal(other.status,201);assert.equal(other.json.id,key);
      assert.deepEqual((await request(path+'/'+key,second)).json,other.json);
      assert.deepEqual((await request(path+'/'+key,first)).json,created.json);
      assert.deepEqual((await request(path,second)).json.items,[other.json]);
      assert.equal((await request(v3,first)).raw,download.raw);
      assert.deepEqual((await request('/dashboard?month=2026-08',first)).json,before.json);
      assert.deepEqual((await request(reportPath,first)).json,report.json);

      await pool.query(`INSERT INTO public.categories(workspace_id,id,name,kind)
        SELECT $1,gen_random_uuid(),'Fictional export bound '||n,'expense' FROM generate_series(1,1001) n`,[second.scope.workspaceId]);
      const rejected=randomUUID();
      expectError(await post(second,path,otherRecord,rejected),422,'currency_v3_export_unavailable');
      expectError(await request(path+'/'+rejected,second),404,'not_found');
      expectError(await request(v3,second),422,'currency_v3_export_unavailable');
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.foreign_currency_transfer_records WHERE workspace_id=$1',[second.scope.workspaceId])).rows[0].count,1);
      if(admission){
        const body={name:'Fictional additional exact EUR',kind:'cash',currencyCode:'EUR',openingAmount:'-12.34'};
        const newKey=randomUUID();
        expectError(await post(denied,accountsV3,body,newKey),404,'not_found');
        expectError(await post(admin,accountsV3,body,newKey),403,'workspace_required');
        expectError(await post(first,accountsV3,body,newKey,{'X-CSRF-Token':''}),403,'csrf_denied');
        expectError(await post(first,accountsV3,body,newKey,{'Origin':'https://example.test'}),403,'origin_denied');
        expectError(await post(first,accountsV3,{...body,workspaceId:second.scope.workspaceId},newKey),400,'invalid_input');
        expectError(await post(first,accountsV3,{...body,openingAmount:'1.001'},newKey),400,'invalid_input');
        const [createdAccount,replayedAccount]=await Promise.all([post(first,accountsV3,body,newKey),post(first,accountsV3,body,newKey)]);
        assert.equal(createdAccount.status,201);assert.equal(replayedAccount.status,201);assert.deepEqual(createdAccount.json,replayedAccount.json);
        assert.deepEqual(createdAccount.json,{id:newKey,name:body.name,kind:'cash',currencyCode:'EUR',minorDigits:2,openingMinor:'-1234',openingAmount:'-12.34',version:1,archivedAt:null});
        expectError(await post(first,accountsV3,{...body,openingAmount:'-12.35'},newKey),409,'idempotency_mismatch');
        expectError(await request(accounts+'/'+newKey,second),404,'not_found');
        assert.equal((await request(accounts,first)).json.items.length,5);
        const changed=await request(v3,first);
        assert.equal(changed.status,200);assert.deepEqual(changed.json.inrLedger,download.json.inrLedger);
        assert.deepEqual(changed.json.foreignTransferRecords,download.json.foreignTransferRecords);
        assert.deepEqual(changed.json.foreignOpeningAccounts.filter((row:{id:string})=>row.id!==newKey),download.json.foreignOpeningAccounts);
        assert.deepEqual(changed.json.foreignAccountProjections.filter((row:{accountId:string})=>row.accountId!==newKey),download.json.foreignAccountProjections);
        assert.deepEqual(changed.json.foreignAccountProjections.find((row:{accountId:string})=>row.accountId===newKey),
          {accountId:newKey,currencyCode:'EUR',minorDigits:2,openingMinor:'-1234',transferDeltaMinor:'0',projectedMinor:'-1234'});
        expectError(await request(v2,first),422,'currency_v3_export_required');
        expectError(await post(first,accounts,{...body,name:'Fictional legacy still held'}),422,'currency_v3_export_required');
        const blockedKey=randomUUID();expectError(await post(second,accountsV3,body,blockedKey),422,'currency_v3_export_unavailable');
        expectError(await request(accounts+'/'+blockedKey,second),404,'not_found');
        assert.equal((await request(accounts,second)).json.items.length,2);
        await start('account-only');expectError(await post(first,accountsV3,body,newKey),404,'not_found');
        assert.notEqual((await features(first)).realCurrencyAccountAdmissionV3,true);
        await start('rehearsal');
        assert.deepEqual((await post(first,accountsV3,body,newKey)).json,createdAccount.json);
        assert.deepEqual((await request('/dashboard?month=2026-08',first)).json,before.json);
        assert.deepEqual((await request(reportPath,first)).json,report.json);
      }

      if(ledgerAdmission){
        // The existing foreign pair and v3 admission both remain valid while
        // legacy writers operate at the exact export category bound.
        const beforeLegacyWrite=await request(v3,first);
        const legacyPost=await post(first,'/transactions',{kind:'expense',accountId:cash.json.id,categoryId:category.json.id,amount:'1.23',occurredAt:'2026-08-02T00:00:00+05:30',notes:'Fictional post-pair INR expense'});
        assert.equal(legacyPost.status,201);
        const afterLegacyWrite=await request(v3,first);assert.equal(afterLegacyWrite.status,200);
        assert.equal(afterLegacyWrite.json.inrLedger.transactions.find((row:{id:string})=>row.id===legacyPost.json.id).amountMinor,'123');
        assert.deepEqual(afterLegacyWrite.json.foreignTransferRecords,beforeLegacyWrite.json.foreignTransferRecords);
        assert.deepEqual(afterLegacyWrite.json.foreignAccountProjections,beforeLegacyWrite.json.foreignAccountProjections);
        const voided=await post(first,'/transactions/'+legacyPost.json.id+'/void',{version:legacyPost.json.version,confirm:true});assert.equal(voided.status,200);
        const baseExport=await request(v3,first);
        assert.equal(baseExport.status,200);
        assert.notEqual(baseExport.json.inrLedger.transactions.find((row:{id:string})=>row.id===legacyPost.json.id).voidedAt,null);
        assert.equal((await request('/dashboard?month=2026-08',first)).json.netBalancePaise,'7295');
        const n=baseExport.json.inrLedger.categories.length;
        assert.ok(n>0&&n<999);
        await pool.query(`INSERT INTO public.categories(workspace_id,id,name,kind)
          SELECT $1,gen_random_uuid(),'Fictional near capacity '||i,'expense' FROM generate_series(1,$2::int) i`,[first.scope.workspaceId,999-n]);
        const near=await request(v3,first);assert.equal(near.status,200);assert.equal(near.json.inrLedger.categories.length,999);
        const nameA={name:'Fictional admission A',kind:'expense'},nameB={name:'Fictional admission B',kind:'expense'};
        const keyA=randomUUID(),keyB=randomUUID();
        const results=await Promise.all([post(first,'/categories',nameA,keyA),post(first,'/categories',nameB,keyB)]);
        const accepted=results.findIndex(row=>row.status===201);assert.ok(accepted===0||accepted===1);
        const rejected=1-accepted,keys=[keyA,keyB],bodies=[nameA,nameB];
        expectError(results[rejected],422,'currency_export_admission_unavailable');
        assert.equal((await request(v3,first)).json.inrLedger.categories.length,1000);
        const exact=await request(v3,first);assert.equal(exact.status,200);
        assert.deepEqual(exact.json.foreignTransferRecords,near.json.foreignTransferRecords);
        assert.deepEqual(exact.json.foreignAccountProjections,near.json.foreignAccountProjections);
        const savedKey=keys[accepted],failedKey=keys[rejected];
        const stored=await pool.query<{key:string}>(`SELECT key::text FROM public.idempotency_keys
          WHERE workspace_id=$1 AND user_id=$2 AND operation='category.create' AND key=ANY($3::uuid[])`,
          [first.scope.workspaceId,first.scope.userId,[savedKey,failedKey]]);
        assert.deepEqual(stored.rows,[{key:savedKey}]);
        assert.deepEqual((await post(first,'/categories',bodies[accepted],savedKey)).json,results[accepted].json);
        expectError(await post(first,'/categories',bodies[rejected],failedKey),422,'currency_export_admission_unavailable');
        await start('ordinary'); // guard is independent of the v3 exposure gate
        expectError(await post(first,'/categories',bodies[rejected],failedKey),422,'currency_export_admission_unavailable');
        await start('hosted');
        expectError(await post(first,'/categories',bodies[rejected],failedKey),422,'currency_export_admission_unavailable');
        await start('rehearsal');
        assert.equal((await request(v3,first)).raw,exact.raw);
        // Ordinary INR-only third owner remains unrestricted by the foreign
        // export cap even when prospective tables are installed.
        const normalName={name:'Fictional ordinary over bound',kind:'expense'};
        const normalCount=(await pool.query<{count:number}>('SELECT count(*)::int AS count FROM public.categories WHERE workspace_id=$1',[denied.scope.workspaceId])).rows[0].count;
        await pool.query(`INSERT INTO public.categories(workspace_id,id,name,kind)
          SELECT $1,gen_random_uuid(),'Fictional ordinary bound '||i,'expense' FROM generate_series(1,$2::int) i`,[denied.scope.workspaceId,1000-normalCount]);
        const normal=await post(denied,'/categories',normalName);assert.equal(normal.status,201);
        assert.equal((await pool.query<{count:number}>('SELECT count(*)::int AS count FROM public.categories WHERE workspace_id=$1',[denied.scope.workspaceId])).rows[0].count,1001);
        // Existing v2-only foreign workspace has no v3 permit: its own complete
        // v2 export is the enforced invariant. Existing pair owner remains isolated.
        const v2Owner=await enroll(5);await v2Permit(v2Owner);
        await create(v2Owner,'Fictional v2 EUR','EUR','1.00');
        const v2Count=(await pool.query<{count:number}>('SELECT count(*)::int AS count FROM public.categories WHERE workspace_id=$1',[v2Owner.scope.workspaceId])).rows[0].count;
        await pool.query(`INSERT INTO public.categories(workspace_id,id,name,kind)
          SELECT $1,gen_random_uuid(),'Fictional v2 near bound '||i,'expense' FROM generate_series(1,$2::int) i`,[v2Owner.scope.workspaceId,1000-v2Count]);
        const v2Full=await request(v2,v2Owner);assert.equal(v2Full.status,200);
        expectError(await post(v2Owner,'/categories',{name:'Fictional v2 blocked',kind:'expense'}),422,'currency_export_admission_unavailable');
        assert.equal((await request(v2,v2Owner)).raw,v2Full.raw);
        // Explicitly restore only the disposable near-capacity fixture; the
        // failed request key is free for a legitimate new attempt.
        await pool.query(`DELETE FROM public.categories WHERE workspace_id=$1 AND name LIKE 'Fictional near capacity %'`,[first.scope.workspaceId]);
        const recovered=await post(first,'/categories',bodies[rejected],failedKey);
        assert.equal(recovered.status,201);
        const final=await request(v3,first);assert.equal(final.status,200);
        assert.deepEqual(final.json.foreignTransferRecords,baseExport.json.foreignTransferRecords);
        assert.deepEqual(final.json.foreignAccountProjections,baseExport.json.foreignAccountProjections);
      }
      assert.deepEqual(await migrate(pool),[]);
      assert.deepEqual(await migrationNames(),names);

      for(const mode of ['ordinary','hosted'] as const) {
        await start(mode);
        const identity=await request('/auth/me',first);
        assert.equal(identity.status,200);
        assert.notEqual(identity.json.features?.realCurrencyAccounts,true);
        assert.notEqual(identity.json.features?.realCurrencyTransferRecords,true);
        assert.notEqual(identity.json.features?.realCurrencyExportV3,true);
        assert.notEqual(identity.json.features?.realCurrencyAccountAdmissionV3,true);
        if(admission) expectError(await post(first,accountsV3,{name:'Fictional denied',kind:'cash',currencyCode:'EUR',openingAmount:'1.00'}),404,'not_found');
        expectError(await request(accounts,first),404,'not_found');
        expectError(await request(path,first),404,'not_found');
        expectError(await request(path+'/'+key,first),404,'not_found');
        expectError(await quote(first,input),404,'not_found');
        expectError(await post(first,path,record,key),404,'not_found');
        expectError(await request(v2,first),404,'not_found');
        expectError(await request(v3,first),404,'not_found');
      }
    } finally { await stop(); }
  } finally { await pool.end(); }
});
