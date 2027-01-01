import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { consumeToken, register } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { dashboard } from '../server/ledger.ts';
import { createAccount, createCategory, runCommand } from '../server/model.ts';
import type { Scope } from '../server/model.ts';
import { migrate } from '../server/migrate.ts';
import { migrationNames } from '../server/migration-readiness.ts';
import { foreignCurrencyAccounts } from '../server/m4/foreign-currency-accounts.ts';
import { foreignCurrencyTransferRecords } from '../server/m4/foreign-currency-transfers.ts';
import { readPersonalCurrencyJson } from '../server/m4/personal-currency-export.ts';
import { readPersonalCsv } from '../server/m2/personal-export.ts';

const release2={enabled:true,exportContract:'personal-currency-v2'},release3={enabled:true,exportContract:'personal-currency-v3'};
const origin='http://127.0.0.1:4173';
test('restricted runtime currency read transition and write privilege blocker',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.GITHUB_REF_TYPE,'branch');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m4-currency-runtime-privilege-qualification');
  assert.equal(process.env.EXPENSEER_CI_M4_RUNTIME_PRIVILEGES,'1');
  assert.equal(process.env.DATABASE_URL,undefined);
  const ownerUrl=localDatabaseUrl(process.env.TEST_DATABASE_URL,'expenseer_test');
  const address=new URL(ownerUrl),runtimePassword=process.env.EXPENSEER_CI_RUNTIME_PASSWORD;
  assert.equal(address.protocol,'postgres:');assert.equal(address.hostname,'127.0.0.1');assert.equal(address.port,'55432');
  assert.equal(address.username,'expenseer_test');assert.match(address.password,/^[A-F0-9]{48}$/);
  assert.ok(runtimePassword&&/^[A-F0-9]{48}$/.test(runtimePassword)&&runtimePassword!==address.password);
  const runtimeAddress=new URL(ownerUrl);runtimeAddress.username='expenseer_fx_runtime_test';runtimeAddress.password=runtimePassword;
  const ownerDb=database(ownerUrl),runtimeDb=database(runtimeAddress.href);
  try{
    async function identity(db:typeof ownerDb,role:string){
      const result=await db.query(`SELECT current_database() AS database,current_user AS role,session_user AS session_role,
        host(inet_server_addr()) AS host,inet_server_port() AS port,
        has_database_privilege(current_user,'expenseer_dev','CONNECT') AS dev_connect,
        r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolbypassrls,r.rolreplication,
        EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid) AS member
        FROM pg_roles r WHERE r.rolname=current_user`);
      assert.deepEqual(result.rows,[{database:'expenseer_test',role,session_role:role,host:'127.0.0.1',
        port:55432,dev_connect:false,rolsuper:false,rolcreatedb:false,rolcreaterole:false,rolbypassrls:false,rolreplication:false,member:false}]);
    }
    await identity(ownerDb,'expenseer_test');await identity(runtimeDb,'expenseer_fx_runtime_test');
    assert.deepEqual((await runtimeDb.query(`SELECT has_database_privilege(current_user,current_database(),'CREATE') AS db_create,
      has_schema_privilege(current_user,'public','CREATE') AS schema_create`)).rows,[{db_create:false,schema_create:false}]);
    const names=await migrationNames();assert.equal(names.length,12);assert.deepEqual(await migrate(ownerDb),names);
    // Mirror the current reviewed preview role's table/column grant shape, but
    // for this distinct disposable synthetic runtime only. Do not call the
    // production preview provisioner or grant any currency privileges yet.
    await ownerDb.query(`GRANT USAGE ON SCHEMA public TO expenseer_fx_runtime_test;
      GRANT SELECT ON expenseer_migrations, users, workspaces, memberships, subscriptions, operational_admins,
        sessions, accounts, categories, transactions, ledger_entries, idempotency_keys TO expenseer_fx_runtime_test;
      GRANT UPDATE (name) ON users TO expenseer_fx_runtime_test;
      GRANT UPDATE (show_archived_accounts) ON memberships TO expenseer_fx_runtime_test;
      GRANT INSERT, DELETE ON sessions TO expenseer_fx_runtime_test;
      GRANT INSERT ON accounts, categories, transactions, idempotency_keys TO expenseer_fx_runtime_test;
      GRANT UPDATE (name, kind, opening_paise, archived_at, version) ON accounts TO expenseer_fx_runtime_test;
      GRANT UPDATE (name, archived_at, version) ON categories TO expenseer_fx_runtime_test;
      GRANT UPDATE (kind, account_id, destination_id, category_id, amount_paise, occurred_at, notes, voided_at, version)
        ON transactions TO expenseer_fx_runtime_test;
      GRANT UPDATE (response) ON idempotency_keys TO expenseer_fx_runtime_test`);
    type Actor={scope:Scope;email:string;password:string};
    async function actor(n:number):Promise<Actor>{
      const email='m4-runtime-privileges-'+randomUUID()+'@example.test',password=randomUUID();
      const issued=await register(ownerDb,{email,password,name:'Fictional runtime owner '+n},true);
      assert.ok(issued.localToken);await consumeToken(ownerDb,'verify',issued.localToken);
      const {rows:[scope]}=await ownerDb.query<Scope>(`SELECT m.workspace_id AS "workspaceId",m.user_id AS "userId"
        FROM memberships m JOIN users u ON u.id=m.user_id WHERE u.email=$1 AND u.verified_at IS NOT NULL`,[email]);
      assert.ok(scope);return {scope,email,password};
    }
    const first=await actor(1),second=await actor(2),ordinary=await actor(3),v2=await actor(4);
    const categoryCommand=(who:Actor,name:string,key=randomUUID())=>({scope:who.scope,operation:'category.create',key,payload:{name,kind:'expense' as const}});
    const save=(command:ReturnType<typeof categoryCommand>)=>runCommand(runtimeDb,command,
      client=>createCategory(client,command.scope.workspaceId,command.payload));
    const baseline=categoryCommand(ordinary,'Fictional ordinary pre-schema');
    assert.equal((await save(baseline)).name,baseline.payload.name);
    const inr=await runCommand(runtimeDb,{scope:first.scope,operation:'account.create',key:randomUUID(),payload:{name:'Fictional INR cash',kind:'cash',opening:'75.00'}},
      client=>createAccount(client,first.scope.workspaceId,{name:'Fictional INR cash',kind:'cash',opening:'75.00'}));
    assert.equal(inr.balancePaise,'7500');
    const count=async(who:Actor)=>(await ownerDb.query<{count:number}>('SELECT count(*)::int AS count FROM categories WHERE workspace_id=$1',[who.scope.workspaceId])).rows[0].count;
    const beforeCount=await count(ordinary);
    const apply=async(filename:string)=>inTransaction(ownerDb,async client=>{
      await client.query(await readFile(new URL('../server/m4/release/'+filename,import.meta.url),'utf8'));
    });
    await apply('013_foreign_currency_accounts.up.sql');await apply('014_foreign_currency_transfers.up.sql');
    // Proven operational transition hazard: even an INR-only legacy writer
    // reaches the currency existence guard after 013; no SELECT privilege
    // means safe rollback, not silently assuming an empty foreign schema.
    const blocked=categoryCommand(ordinary,'Fictional staged read permission');
    await assert.rejects(save(blocked),{code:'42501'});
    assert.equal(await count(ordinary),beforeCount);
    assert.equal((await ownerDb.query(`SELECT 1 FROM idempotency_keys WHERE workspace_id=$1 AND user_id=$2 AND operation='category.create' AND key=$3`,
      [ordinary.scope.workspaceId,ordinary.scope.userId,blocked.key])).rowCount,0);
    // Minimum read-only bridge, CI-only; never grant INSERT or UPDATE on
    // permits, currency catalogue, opening or paired records. It is not a
    // permission set for enabling currency write routes.
    const foreignTables=['foreign_currency_units','foreign_currency_release_permits','foreign_currency_accounts',
      'foreign_currency_transfer_release_permits','foreign_currency_transfer_records','foreign_currency_transfer_legs'];
    await ownerDb.query(`GRANT SELECT ON public.foreign_currency_release_permits,public.foreign_currency_accounts,
      public.foreign_currency_transfer_release_permits,public.foreign_currency_transfer_records
      TO expenseer_fx_runtime_test`);
    const grants=await ownerDb.query<{name:string;select_allowed:boolean;write_allowed:boolean;delegated:boolean}>(`SELECT c.relname AS name,
      has_table_privilege('expenseer_fx_runtime_test',c.oid,'SELECT') AS select_allowed,
      EXISTS(SELECT 1 FROM unnest(ARRAY['INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p
        WHERE has_table_privilege('expenseer_fx_runtime_test',c.oid,p)) OR
      EXISTS(SELECT 1 FROM pg_attribute a CROSS JOIN unnest(ARRAY['INSERT','UPDATE','REFERENCES']) p
        WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
          AND has_column_privilege('expenseer_fx_runtime_test',c.oid,a.attnum,p)) AS write_allowed,
      has_table_privilege('expenseer_fx_runtime_test',c.oid,'SELECT WITH GRANT OPTION') AS delegated
      FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relname=ANY($1::text[]) ORDER BY c.relname`,[foreignTables]);
    assert.equal(grants.rows.length,foreignTables.length);
    const requiredRead=new Set(['foreign_currency_release_permits','foreign_currency_accounts','foreign_currency_transfer_release_permits','foreign_currency_transfer_records']);
    assert.ok(grants.rows.every(row=>row.select_allowed===requiredRead.has(row.name)&&!row.write_allowed&&!row.delegated));
    assert.equal((await ownerDb.query(`SELECT has_function_privilege('expenseer_fx_runtime_test',
      'public.reject_foreign_currency_transfer_mutation()','EXECUTE') AS allowed`)).rows[0].allowed,false);
    assert.equal((await save(blocked)).name,blocked.payload.name);
    assert.equal(await count(ordinary),beforeCount+1);

    // Only the synthetic schema owner establishes records and permits.
    for(const who of [first,second,v2])await ownerDb.query(`INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract)
      VALUES($1,$2,'personal-currency-v2')`,[who.scope.workspaceId,who.scope.userId]);
    for(const who of [first,second])await ownerDb.query(`INSERT INTO public.foreign_currency_transfer_release_permits(workspace_id,owner_user_id,export_contract)
      VALUES($1,$2,'personal-currency-v3')`,[who.scope.workspaceId,who.scope.userId]);
    const ownerAccounts=foreignCurrencyAccounts(ownerDb,release3),ownerPairs=foreignCurrencyTransferRecords(ownerDb,release3);
    async function opening(who:Actor,name:string,currencyCode:string,openingAmount:string){
      return ownerAccounts.create(who.scope,{id:randomUUID(),name,kind:'cash',currencyCode,openingAmount});
    }
    const usd=await opening(first,'Fictional USD','USD','100.00'),kwd=await opening(first,'Fictional KWD','KWD','-0.001');
    await opening(second,'Fictional second EUR','EUR','1.23');
    await foreignCurrencyAccounts(ownerDb,release2).create(v2.scope,{id:randomUUID(),name:'Fictional v2 JPY',kind:'cash',currencyCode:'JPY',openingAmount:'100'});
    const input={id:randomUUID(),sourceId:usd.id,targetId:kwd.id,sourceAmount:'12.05',confirmedTargetAmount:'1.506',
      rateTargetMajorPerSourceMajor:'0.125',occurredAt:'2026-08-01T00:00:00+05:30'};
    const stored=await ownerPairs.record(first.scope,input);
    const before=await ownerPairs.exportJson(first.scope);
    const readAccounts=foreignCurrencyAccounts(runtimeDb,release3),readPairs=foreignCurrencyTransferRecords(runtimeDb,release3);
    assert.equal(await readPairs.exportJson(first.scope),before);
    assert.deepEqual(await readPairs.overview(first.scope),await ownerPairs.overview(first.scope));
    assert.equal((await readAccounts.list(first.scope)).length,2);
    assert.deepEqual(await readPairs.read(first.scope,stored.id),stored);
    assert.equal((await readPairs.quote(first.scope,{sourceId:usd.id,targetId:kwd.id,sourceAmount:'12.05',rateTargetMajorPerSourceMajor:'0.125'})).targetMinor,'1506');
    assert.equal(await readPersonalCurrencyJson(runtimeDb,v2.scope,release2),await readPersonalCurrencyJson(ownerDb,v2.scope,release2));
    await assert.rejects(readPairs.read(second.scope,stored.id),{code:'not_found'});
    await assert.rejects(readPairs.exportJson(v2.scope),{code:'not_found'});
    await assert.rejects(readPairs.exportJson({workspaceId:first.scope.workspaceId,userId:second.scope.userId}),{code:'not_found'});
    // The current row locks require UPDATE on otherwise immutable/read-only
    // relations. Prove the real service cannot write under the read bridge;
    // do not grant mutable authorization columns as a shortcut.
    for(const table of ['subscriptions','foreign_currency_release_permits','foreign_currency_transfer_release_permits','foreign_currency_accounts']){
      await assert.rejects(runtimeDb.query('SELECT 1 FROM public.'+table+' LIMIT 1 FOR SHARE'),{code:'42501'});
    }
    await assert.rejects(readAccounts.create(first.scope,{id:randomUUID(),name:'Fictional blocked account',kind:'cash',currencyCode:'EUR',openingAmount:'1.00'}),{code:'42501'});
    await assert.rejects(readPairs.record(first.scope,{...input,id:randomUUID()}),{code:'42501'});
    await assert.rejects(runtimeDb.query('UPDATE public.foreign_currency_release_permits SET export_contract=export_contract'),{code:'42501'});
    await assert.rejects(runtimeDb.query('DELETE FROM public.foreign_currency_transfer_records'),{code:'42501'});
    await assert.rejects(runtimeDb.query('TRUNCATE public.foreign_currency_accounts'),{code:'42501'});
    await assert.rejects(runtimeDb.query('CREATE TABLE public.forbidden_runtime_table(id integer)'),{code:'42501'});
    assert.equal(await readPairs.exportJson(first.scope),before);
    // With the read bridge, normal legacy writes are still admitted against
    // the complete scoped v3 snapshot without any new FX write power.
    const after=categoryCommand(first,'Fictional legitimate INR category');
    const added=await save(after);assert.equal(added.name,after.payload.name);
    const exported=JSON.parse(await readPairs.exportJson(first.scope)),original=JSON.parse(before);
    assert.deepEqual(exported.foreignTransferRecords,original.foreignTransferRecords);
    assert.deepEqual(exported.foreignAccountProjections,original.foreignAccountProjections);
    assert.equal(exported.inrLedger.categories.length,original.inrLedger.categories.length+1);
    assert.equal((await dashboard(runtimeDb,first.scope.workspaceId,'2026-08')).netBalancePaise,'7500');
    await assert.rejects(readPersonalCsv(runtimeDb,first.scope),{code:'currency_export_required'});
    assert.ok((await readPersonalCsv(runtimeDb,ordinary.scope)).length>0);

    for(const mode of ['ordinary','hosted'] as const){
      let server:Server|undefined;
      const ingress=mode==='hosted'?randomBytes(32).toString('hex'):undefined;
      try{
        const app=createApp({pool:runtimeDb,origin,localTest:true,enablePersonalCsv:true,hostedIngressToken:ingress});
        server=await new Promise<Server>((resolve,reject)=>{const s=app.listen(4173,'127.0.0.1',()=>resolve(s));s.once('error',reject);});
        const headers={'Connection':'close',...(ingress?{'X-Forwarded-Proto':'https','X-Expenseer-Ingress':ingress}:{})};
        const login=await fetch(origin+'/api/v1/auth/login',{method:'POST',headers:{...headers,Origin:origin,'Content-Type':'application/json'},
          body:JSON.stringify({email:first.email,password:first.password})});
        assert.equal(login.status,200);const cookie=login.headers.get('set-cookie')?.split(';')[0];assert.ok(cookie);await login.text();
        const request=async(path:string)=>fetch(origin+'/api/v1'+path,{headers:{...headers,Cookie:cookie!}});
        const me=await request('/auth/me');assert.equal(me.status,200);const identity=await me.json();
        assert.notEqual(identity.features?.realCurrencyAccounts,true);assert.notEqual(identity.features?.realCurrencyTransferRecords,true);
        assert.notEqual(identity.features?.realCurrencyExportV3,true);assert.notEqual(identity.features?.realCurrencyAccountAdmissionV3,true);
        for(const path of ['/foreign-accounts','/foreign-transfers','/exports/personal-currency-v2.json','/exports/personal-currency-v3.json']){
          const response=await request(path);assert.equal(response.status,404);await response.text();
        }
        if(mode==='ordinary'){const response=await request('/exports/personal.csv');assert.equal(response.status,422);await response.text();}
      }finally{const active=server;if(active)await new Promise<void>((resolve,reject)=>active.close(error=>error?reject(error):resolve()));}
    }
    assert.deepEqual(await migrate(ownerDb),[]);
  }finally{await Promise.all([ownerDb.end(),runtimeDb.end()]);}
});
