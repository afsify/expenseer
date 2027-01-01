import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { promisify, isDeepStrictEqual } from 'node:util';
import type { Server } from 'node:http';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { consumeToken, register } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { createTransaction, dashboard } from '../server/ledger.ts';
import { createAccount, createCategory, runCommand } from '../server/model.ts';
import type { Scope } from '../server/model.ts';
import { migrate } from '../server/migrate.ts';
import { migrationNames } from '../server/migration-readiness.ts';
import { foreignCurrencyAccounts } from '../server/m4/foreign-currency-accounts.ts';
import { foreignCurrencyTransferRecords } from '../server/m4/foreign-currency-transfers.ts';
import { readPersonalCurrencyJson } from '../server/m4/personal-currency-export.ts';
import { readPersonalCsv } from '../server/m2/personal-export.ts';
import { readPersonalXlsx } from '../server/m3/personal-xlsx.ts';

const run=promisify(execFile);
const sourceDb='expenseer_test',restoreDb='expenseer_restore_test';
const release2={enabled:true,exportContract:'personal-currency-v2'},release3={enabled:true,exportContract:'personal-currency-v3'};
const origin='http://127.0.0.1:4173';
test('isolated PostgreSQL backup and restore preserves complete currency v3 records and guards',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.GITHUB_REF_TYPE,'branch');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m4-currency-backup-restore-qualification');
  assert.equal(process.env.EXPENSEER_CI_M4_BACKUP_RESTORE,'1');
  assert.equal(process.env.DATABASE_URL,undefined);
  const sourceUrl=localDatabaseUrl(process.env.TEST_DATABASE_URL,sourceDb);
  const sourceAddress=new URL(sourceUrl);
  assert.equal(sourceAddress.protocol,'postgres:');assert.equal(sourceAddress.hostname,'127.0.0.1');
  assert.equal(sourceAddress.port,'55432');assert.equal(sourceAddress.username,'expenseer_test');
  assert.match(sourceAddress.password,/^[A-F0-9]{48}$/);
  // Only derive the second explicitly named disposable DB from the proved
  // loopback source, not a URL supplied from a production environment.
  const restoreAddress=new URL(sourceUrl);restoreAddress.pathname='/'+restoreDb;
  const bin=process.env.EXPENSEER_PG_BIN,work=process.env.EXPENSEER_CI_RESTORE_WORK;
  assert.ok(bin&&work&&isAbsolute(bin)&&isAbsolute(work));
  assert.equal(await realpath(bin),bin);assert.equal(await realpath(work),work);
  assert.match(bin,/\/expenseer-pg17\.[^/]+\/install\/bin$/);
  assert.match(work,/\/expenseer-m4\.[^/]+$/);
  assert.equal((await stat(work)).mode&0o077,0);
  const pool=database(sourceUrl),restored=database(restoreAddress.href);
  let scratch:string|undefined;
  try{
    async function identity(db:typeof pool,name:string){
      const result=await db.query(`SELECT current_database() AS database,current_user AS role,session_user AS session_role,
        host(inet_server_addr()) AS host,inet_server_port() AS port,
        has_database_privilege(current_user,'expenseer_dev','CONNECT') AS dev_connect,
        r.rolsuper,r.rolcreatedb,r.rolcreaterole,r.rolbypassrls
        FROM pg_roles r WHERE r.rolname=current_user`);
      assert.deepEqual(result.rows,[{database:name,role:'expenseer_test',session_role:'expenseer_test',host:'127.0.0.1',
        port:55432,dev_connect:false,rolsuper:false,rolcreatedb:false,rolcreaterole:false,rolbypassrls:false}]);
      const empty=await db.query(`SELECT count(*)::int AS count FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','S')`);
      assert.equal(empty.rows[0].count,0);
    }
    await identity(pool,sourceDb);await identity(restored,restoreDb);
    const names=await migrationNames();assert.equal(names.length,12);assert.deepEqual(await migrate(pool),names);
    const apply=async(filename:string)=>inTransaction(pool,async client=>{
      await client.query(await readFile(new URL('../server/m4/release/'+filename,import.meta.url),'utf8'));
    });
    type Actor={scope:Scope;email:string;password:string};
    async function owner(n:number):Promise<Actor>{
      const email='m4-backup-restore-'+randomUUID()+'@example.test',password=randomUUID();
      const issued=await register(pool,{email,password,name:'Fictional restore owner '+n},true);
      assert.ok(issued.localToken);await consumeToken(pool,'verify',issued.localToken);
      const {rows:[scope]}=await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId",m.user_id AS "userId"
        FROM memberships m JOIN users u ON u.id=m.user_id WHERE u.email=$1 AND u.verified_at IS NOT NULL`,[email]);
      assert.ok(scope);return {scope,email,password};
    }
    const first=await owner(1),second=await owner(2),v2=await owner(3),ordinary=await owner(4);
    const key=randomUUID(),payload={name:'Fictional INR cash',kind:'cash' as const,opening:'75.00'};
    const command={scope:first.scope,operation:'account.create',key,payload};
    const cash=await runCommand(pool,command,client=>createAccount(client,first.scope.workspaceId,payload));
    const category=await inTransaction(pool,client=>createCategory(client,first.scope.workspaceId,{name:'Fictional INR expense',kind:'expense'}));
    await runCommand(pool,{scope:first.scope,operation:'transaction.create',key:randomUUID(),payload:{synthetic:true}},
      client=>createTransaction(client,first.scope.workspaceId,{kind:'expense',accountId:cash.id,categoryId:category.id,amount:'2.05',
      occurredAt:'2026-08-01T00:00:00+05:30',notes:'Fictional backup INR expense'}));
    const ordinaryCsv=await readPersonalCsv(pool,ordinary.scope),ordinaryXlsx=await readPersonalXlsx(pool,ordinary.scope);
    await apply('013_foreign_currency_accounts.up.sql');await apply('014_foreign_currency_transfers.up.sql');
    for(const {scope} of [first,second,v2])await pool.query(`INSERT INTO public.foreign_currency_release_permits
      (workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v2')`,[scope.workspaceId,scope.userId]);
    for(const {scope} of [first,second])await pool.query(`INSERT INTO public.foreign_currency_transfer_release_permits
      (workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v3')`,[scope.workspaceId,scope.userId]);
    const account2=foreignCurrencyAccounts(pool,release2),account3=foreignCurrencyAccounts(pool,release3);
    const pairs=foreignCurrencyTransferRecords(pool,release3);
    const opening=(actor:Actor,name:string,currencyCode:string,openingAmount:string)=>
      account3.create(actor.scope,{id:randomUUID(),name,kind:'cash',currencyCode,openingAmount});
    const usd=await opening(first,'=2+2','USD','100.00'),kwd=await opening(first,'Fictional KWD','KWD','-0.001');
    const otherUsd=await opening(second,'Fictional USD','USD','12.00'),otherKwd=await opening(second,'Fictional KWD','KWD','0.000');
    await account2.create(v2.scope,{id:randomUUID(),name:'Fictional exact JPY',kind:'cash',currencyCode:'JPY',openingAmount:'9000000000000000'});
    const pairInput={id:randomUUID(),sourceId:usd.id,targetId:kwd.id,sourceAmount:'12.05',confirmedTargetAmount:'1.506',
      rateTargetMajorPerSourceMajor:'0.125',occurredAt:'2026-08-01T00:00:00+05:30'};
    const pair=await pairs.record(first.scope,pairInput);
    const other=await pairs.record(second.scope,{...pairInput,sourceId:otherUsd.id,targetId:otherKwd.id,sourceAmount:'1.00',
      confirmedTargetAmount:'1.000',rateTargetMajorPerSourceMajor:'1'});
    assert.equal(other.id,pair.id);
    const extraInput={id:randomUUID(),name:'Fictional additional EUR',kind:'cash',currencyCode:'EUR',openingAmount:'-12.34'};
    const extra=await account3.create(first.scope,extraInput);
    const before=await pairs.exportJson(first.scope),otherBefore=await pairs.exportJson(second.scope);
    const v2Before=await readPersonalCurrencyJson(pool,v2.scope,release2),dashboardBefore=await dashboard(pool,first.scope.workspaceId,'2026-08');
    assert.equal(dashboardBefore.netBalancePaise,'7295');
    const overview=await pairs.overview(first.scope);
    assert.equal(overview.items.length,1);
    assert.deepEqual(overview.projections.map(row=>[row.currencyCode,row.projectedMinor]).sort(),[['EUR','-1234'],['KWD','1505'],['USD','8795']]);
    const metadata=async(db:typeof pool)=>{
      const constraints=await db.query(`SELECT c.relname,x.conname,pg_get_constraintdef(x.oid) AS definition,x.convalidated
        FROM pg_constraint x JOIN pg_class c ON c.oid=x.conrelid
        WHERE c.relnamespace='public'::regnamespace AND c.relname LIKE 'foreign_currency_%' ORDER BY c.relname,x.conname`);
      const triggers=await db.query(`SELECT c.relname,t.tgname,t.tgenabled,pg_get_triggerdef(t.oid) AS definition
        FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
        WHERE c.relnamespace='public'::regnamespace AND c.relname='foreign_currency_transfer_records'
          AND NOT t.tgisinternal ORDER BY t.tgname`);
      const acl=await db.query(`SELECT c.relname,pg_get_userbyid(c.relowner) AS owner,
        CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
        pg_get_userbyid(a.grantor) AS grantor,a.privilege_type,a.is_grantable
        FROM pg_class c CROSS JOIN LATERAL aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a
        WHERE c.relnamespace='public'::regnamespace AND c.relname LIKE 'foreign_currency_%' AND c.relkind IN ('r','v')
        ORDER BY c.relname,grantee,grantor,a.privilege_type`);
      const functions=await db.query(`SELECT p.proname,pg_get_functiondef(p.oid) AS definition,pg_get_userbyid(p.proowner) AS owner,
        CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
        pg_get_userbyid(a.grantor) AS grantor,a.privilege_type,a.is_grantable
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        WHERE n.nspname='public' AND p.proname='reject_foreign_currency_transfer_mutation'
        ORDER BY grantee,grantor,a.privilege_type`);
      const migration=await db.query('SELECT name,checksum FROM public.expenseer_migrations ORDER BY name');
      const permits=await db.query(`SELECT workspace_id,owner_user_id,export_contract FROM public.foreign_currency_release_permits
        ORDER BY workspace_id,owner_user_id`);
      const transferPermits=await db.query(`SELECT workspace_id,owner_user_id,account_export_contract,export_contract
        FROM public.foreign_currency_transfer_release_permits ORDER BY workspace_id,owner_user_id`);
      const legs=await db.query(`SELECT workspace_id,owner_user_id,transfer_id,account_id,currency_code,minor_digits,signed_minor::text AS signed_minor
        FROM public.foreign_currency_transfer_legs ORDER BY workspace_id,transfer_id,account_id`);
      const keys=await db.query(`SELECT workspace_id,user_id,operation,key,request_hash,response FROM public.idempotency_keys
        ORDER BY workspace_id,user_id,operation,key`);
      return {constraints:constraints.rows,triggers:triggers.rows,acl:acl.rows,functions:functions.rows,migration:migration.rows,
        permits:permits.rows,transferPermits:transferPermits.rows,keys:keys.rows,legs:legs.rows};
    };
    const sourceMetadata=await metadata(pool);
    assert.equal(sourceMetadata.triggers.length,2);
    assert.equal(sourceMetadata.functions.length,1);
    assert.ok(!sourceMetadata.acl.some(row=>row.grantee==='PUBLIC')&&!sourceMetadata.functions.some(row=>row.grantee==='PUBLIC'));
    assert.equal(sourceMetadata.permits.length,3);assert.equal(sourceMetadata.transferPermits.length,2);
    assert.equal(sourceMetadata.keys.length,2);assert.equal(sourceMetadata.legs.length,4);
    scratch=await mkdtemp(join(work,'currency-restore-'));
    const archive=join(scratch,'fixture.dump');
    const env={PATH:'/usr/bin:/bin',LC_ALL:'C',PGPASSWORD:sourceAddress.password,PGCONNECT_TIMEOUT:'5'};
    async function pg(tool:'pg_dump'|'pg_restore',args:string[]){
      try{
        return await run(join(bin!,tool),args,{env,encoding:'utf8',timeout:60000,maxBuffer:1024*1024});
      }catch{throw new Error('Disposable '+tool+' failed.');}
    }
    assert.equal((await pg('pg_dump',['--version'])).stdout.trim(),'pg_dump (PostgreSQL) 17.12');
    assert.equal((await pg('pg_restore',['--version'])).stdout.trim(),'pg_restore (PostgreSQL) 17.12');
    const connection=['--host=127.0.0.1','--port=55432','--username=expenseer_test','--no-password'];
    // Full database archive, no table filter, no --no-acl; private runner file
    // only. Both DB creation roles are identical, which is not a role migration.
    await pg('pg_dump',[...connection,'--format=custom','--file='+archive,sourceDb]);
    const file=await stat(archive);assert.ok(file.isFile()&&file.size>0&&file.size<32*1024*1024&&(file.mode&0o077)===0);
    const checksum=createHash('sha256').update(await readFile(archive)).digest('hex');
    await pg('pg_restore',[...connection,'--dbname='+restoreDb,'--no-owner','--single-transaction','--exit-on-error',archive]);
    assert.equal(createHash('sha256').update(await readFile(archive)).digest('hex'),checksum);
    const restoredPairs=foreignCurrencyTransferRecords(restored,release3),restoredAccounts=foreignCurrencyAccounts(restored,release3);
    const restoredMetadata=await metadata(restored);
    const fields={
      constraints:['relname','conname','definition','convalidated'],
      triggers:['relname','tgname','tgenabled','definition'],
      acl:['relname','owner','grantee','grantor','privilege_type','is_grantable'],
      functions:['proname','definition','owner','grantee','grantor','privilege_type','is_grantable'],
      migration:['name','checksum'],
      permits:['workspace_id','owner_user_id','export_contract'],
      transferPermits:['workspace_id','owner_user_id','account_export_contract','export_contract'],
      keys:['workspace_id','user_id','operation','key','request_hash','response'],
      legs:['workspace_id','owner_user_id','transfer_id','account_id','currency_code','minor_digits','signed_minor'],
    } as const;
    for(const group of Object.keys(fields) as (keyof typeof fields)[]){
      const expected=sourceMetadata[group],actual=restoredMetadata[group];
      if(isDeepStrictEqual(expected,actual))continue;
      const unordered=isDeepStrictEqual(expected.map(row=>JSON.stringify(row)).sort(),actual.map(row=>JSON.stringify(row)).sort());
      console.log('BACKUP_METADATA group='+group+' expected='+expected.length+' actual='+actual.length+' unorderedEqual='+unordered);
      const index=expected.findIndex((row,i)=>!isDeepStrictEqual(row,actual[i]));
      if(index>=0&&actual[index]){
        for(const field of fields[group]){
          const before=(expected[index] as Record<string,unknown>)[field],after=(actual[index] as Record<string,unknown>)[field];
          if(!isDeepStrictEqual(before,after)){
            const whitespaceEqual=typeof before==='string'&&typeof after==='string'&&before.replace(/\s+/g,' ').trim()===after.replace(/\s+/g,' ').trim();
            console.log('BACKUP_FIELD group='+group+' index='+index+' field='+field+' whitespaceEqual='+whitespaceEqual);
          }
        }
      }
    }

    if(!isDeepStrictEqual(sourceMetadata.constraints,restoredMetadata.constraints)){
      // Extra diagnostic snapshots only. Do not modify the original metadata
      // capture or the complete assertion. No catalog values are logged.
      const constraintIndex=sourceMetadata.constraints.findIndex((row,i)=>!isDeepStrictEqual(row,restoredMetadata.constraints[i]));
      try{
        const structural=async(db:typeof pool)=>inTransaction(db,async client=>{
          await client.query('SET LOCAL search_path TO pg_catalog,public');
          const result=await client.query(`SELECT c.relname,x.conname,x.contype,
            r.relname AS referenced_table,
            ARRAY(SELECT a.attname::text FROM unnest(x.conkey) WITH ORDINALITY AS k(attnum,ord)
              JOIN pg_attribute a ON a.attrelid=x.conrelid AND a.attnum=k.attnum ORDER BY k.ord) AS columns,
            ARRAY(SELECT a.attname::text FROM unnest(x.confkey) WITH ORDINALITY AS k(attnum,ord)
              JOIN pg_attribute a ON a.attrelid=x.confrelid AND a.attnum=k.attnum ORDER BY k.ord) AS referenced_columns,
            ARRAY[x.condeferrable,x.condeferred,x.convalidated,x.connoinherit,x.conislocal,x.conparentid=0] AS flags,
            x.coninhcount, x.confupdtype, x.confdeltype, x.confmatchtype,
            x.conpfeqop::text AS pk_ops,x.conppeqop::text AS pp_ops,x.conffeqop::text AS ff_ops,
            x.conbin::text AS expression_tree,pg_get_expr(x.conbin,x.conrelid) AS expression,
            pg_get_constraintdef(x.oid) AS stable_definition,
            current_setting('search_path') AS diagnostic_path
            FROM pg_constraint x JOIN pg_class c ON c.oid=x.conrelid
              LEFT JOIN pg_class r ON r.oid=x.confrelid
            WHERE c.relnamespace='public'::regnamespace AND c.relname LIKE 'foreign_currency_%'
            ORDER BY c.relname,x.conname`);
          return result.rows[constraintIndex];
        },true);
        const [expected,actual]=await Promise.all([structural(pool),structural(restored)]);
        if(!expected||!actual)console.log('BACKUP_STRUCTURE unavailable=true');
        else{
          const knownTables=new Set(['foreign_currency_accounts','foreign_currency_release_permits','foreign_currency_transfer_records',
            'foreign_currency_transfer_release_permits','foreign_currency_units','memberships']);
          const knownColumns=new Set(['workspace_id','owner_user_id','user_id','id','code','name','kind','minor_digits','currency_code',
            'export_contract','account_export_contract','opening_minor','archived_at','version','created_at','source_id','target_id',
            'source_currency','target_currency','source_digits','target_digits','debit_minor','credit_minor','rate_target_per_source',
            'rounded','occurred_at','recorded_at','source_factor','target_factor']);
          const known=(row:Record<string,unknown>)=>typeof row.relname==='string'&&knownTables.has(row.relname)
            && (row.referenced_table===null||typeof row.referenced_table==='string'&&knownTables.has(row.referenced_table))
            &&[row.columns,row.referenced_columns].every(list=>Array.isArray(list)&&list.every(value=>typeof value==='string'&&knownColumns.has(value)));
          const type=expected.contype==='f'?'foreign-key':expected.contype==='c'?'check':expected.contype==='p'?'primary-key':expected.contype==='u'?'unique':'other';
          const equal=(...keys:string[])=>keys.every(key=>isDeepStrictEqual(expected[key],actual[key]));
          console.log('BACKUP_STRUCTURE index='+constraintIndex+' type='+type+' knownIdentifiers='+(known(expected)&&known(actual))+
            ' identityEqual='+equal('relname','conname','contype')+' columnsEqual='+equal('columns')+
            ' referencedTableEqual='+equal('referenced_table')+' referencedColumnsEqual='+equal('referenced_columns')+
            ' optionsEqual='+equal('flags','coninhcount','confupdtype','confdeltype','confmatchtype')+
            ' operatorsEqual='+equal('pk_ops','pp_ops','ff_ops')+' treeEqual='+equal('expression_tree')+
            ' expressionEqual='+equal('expression')+' stableDefinitionEqual='+equal('stable_definition')+
            ' searchPathEqual='+equal('diagnostic_path'));
        }
      }catch{console.log('BACKUP_STRUCTURE unavailable=true');}
    }
    assert.deepEqual(restoredMetadata,sourceMetadata);
    assert.equal(await restoredPairs.exportJson(first.scope),before);assert.equal(await restoredPairs.exportJson(second.scope),otherBefore);
    assert.equal(await readPersonalCurrencyJson(restored,v2.scope,release2),v2Before);
    assert.equal(await readPersonalCsv(restored,ordinary.scope),ordinaryCsv);assert.deepEqual(await readPersonalXlsx(restored,ordinary.scope),ordinaryXlsx);
    assert.deepEqual(await dashboard(restored,first.scope.workspaceId,'2026-08'),dashboardBefore);
    assert.deepEqual(await restoredPairs.overview(first.scope),overview);
    assert.deepEqual(await restoredPairs.record(first.scope,pairInput),pair);
    assert.deepEqual(await restoredAccounts.create(first.scope,extraInput),extra);
    assert.deepEqual(await runCommand(restored,command,async()=>{assert.fail('Restored idempotency key unexpectedly executed');}),cash);
    await assert.rejects(restoredPairs.record(first.scope,{...pairInput,rateTargetMajorPerSourceMajor:'0.126',confirmedTargetAmount:'1.518'}),{code:'idempotency_mismatch'});
    await assert.rejects(restoredPairs.exportJson(ordinary.scope),{code:'not_found'});
    await assert.rejects(restoredPairs.exportJson(v2.scope),{code:'not_found'});
    await assert.rejects(restoredPairs.exportJson({workspaceId:first.scope.workspaceId,userId:second.scope.userId}),{code:'not_found'});
    await assert.rejects(readPersonalCurrencyJson(restored,first.scope,release2),{code:'currency_v3_export_required'});
    await assert.rejects(readPersonalCsv(restored,first.scope),{code:'currency_export_required'});
    await assert.rejects(readPersonalXlsx(restored,first.scope),{code:'currency_export_required'});
    await assert.rejects(restored.query('UPDATE public.foreign_currency_transfer_records SET rounded=rounded WHERE workspace_id=$1',[first.scope.workspaceId]),{code:'23514'});
    await assert.rejects(restored.query('DELETE FROM public.foreign_currency_transfer_records WHERE workspace_id=$1',[first.scope.workspaceId]),{code:'23514'});
    await assert.rejects(restored.query('TRUNCATE public.foreign_currency_transfer_records'),{code:'23514'});
    await assert.rejects(restored.query(`INSERT INTO public.foreign_currency_transfer_records
      (workspace_id,owner_user_id,id,source_id,target_id,source_currency,target_currency,source_digits,target_digits,debit_minor,credit_minor,rate_target_per_source,rounded,occurred_at)
      SELECT workspace_id,owner_user_id,$3,source_id,$4,source_currency,target_currency,source_digits,target_digits,debit_minor,credit_minor,rate_target_per_source,rounded,occurred_at
      FROM public.foreign_currency_transfer_records WHERE workspace_id=$1 AND id=$2`,
      [first.scope.workspaceId,pair.id,randomUUID(),otherKwd.id]),{code:'23503'});
    assert.deepEqual(await migrate(restored),[]);assert.deepEqual(await metadata(restored),sourceMetadata);
    assert.equal(await restoredPairs.exportJson(first.scope),before);
    assert.equal(await pairs.exportJson(first.scope),before); // source untouched by restore checks

    // The restored database must not enable FX routes just because records or
    // permits survived. Real routes use the same application as previous CI.
    for(const mode of ['ordinary','hosted'] as const){
      let server:Server|undefined;
      const ingress=mode==='hosted'?randomBytes(32).toString('hex'):undefined;
      try{
        const app=createApp({pool:restored,origin,localTest:true,enablePersonalCsv:true,hostedIngressToken:ingress});
        server=await new Promise<Server>((resolve,reject)=>{const s=app.listen(4173,'127.0.0.1',()=>resolve(s));s.once('error',reject);});
        const headers={'Connection':'close',...(ingress?{'X-Forwarded-Proto':'https','X-Expenseer-Ingress':ingress}:{})};
        const login=await fetch(origin+'/api/v1/auth/login',{method:'POST',headers:{...headers,Origin:origin,'Content-Type':'application/json'},
          body:JSON.stringify({email:first.email,password:first.password})});
        assert.equal(login.status,200);
        const cookie=login.headers.get('set-cookie')?.split(';')[0];assert.ok(cookie);
        await login.text();
        const request=async(path:string)=>fetch(origin+'/api/v1'+path,{headers:{...headers,Cookie:cookie!}});
        const me=await request('/auth/me');assert.equal(me.status,200);
        const identity=await me.json();
        assert.notEqual(identity.features?.realCurrencyAccounts,true);
        assert.notEqual(identity.features?.realCurrencyTransferRecords,true);
        assert.notEqual(identity.features?.realCurrencyExportV3,true);
        assert.notEqual(identity.features?.realCurrencyAccountAdmissionV3,true);
        for(const path of ['/foreign-accounts','/foreign-transfers','/exports/personal-currency-v2.json','/exports/personal-currency-v3.json']){
          const response=await request(path);assert.equal(response.status,404);await response.text();
        }
        if(mode==='ordinary'){
          const response=await request('/exports/personal.csv');assert.equal(response.status,422);await response.text();
        }
      }finally{const active=server;if(active)await new Promise<void>((resolve,reject)=>active.close(error=>error?reject(error):resolve()));}
    }
  }finally{
    await Promise.all([pool.end(),restored.end()]);
    if(scratch)await rm(scratch,{recursive:true,force:true});
  }
});
