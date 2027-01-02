import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { promisify, isDeepStrictEqual } from 'node:util';
import type { Server } from 'node:http';
import test from 'node:test';
import type { PoolClient } from 'pg';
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

import { applyRateForwardWithReceipt } from './fixtures/m4-rate-forward-receipt.ts';
import { verifyManagedPreviewAdmission } from './fixtures/m4-managed-preview-admission.ts';
import { attestFxCatalog, buildFxCatalogReference, exactFixtureFuncformatDelta, matchesObservedRestoredFxPostimage, isRestoredFxAttestationContext } from './fixtures/m4-fx-catalog-attestation.ts';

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
    await verifyManagedPreviewAdmission(pool,'baseline');
    const accountReleaseSql=await readFile(new URL('../server/m4/release/013_foreign_currency_accounts.up.sql',import.meta.url),'utf8');
    const transferReleaseSql=await readFile(new URL('../server/m4/release/014_foreign_currency_transfers.up.sql',import.meta.url),'utf8');
    const rateForwardSql=await readFile(new URL('../server/m4/release/014_rate_check_flatten.forward.sql',import.meta.url),'utf8');
    const releaseSql={
      '013_foreign_currency_accounts.up.sql':accountReleaseSql,
      '014_foreign_currency_transfers.up.sql':transferReleaseSql,
      '014_rate_check_flatten.forward.sql':rateForwardSql,
    };
    const apply=async(filename:keyof typeof releaseSql)=>inTransaction(pool,async client=>{
      await client.query(releaseSql[filename]);
    });
    const readRateCheck=async(db:typeof pool|PoolClient)=>{
      const {rows}=await db.query<{oid:string;definition:string;valid:boolean}>(`SELECT oid::text,
        pg_get_constraintdef(oid) AS definition,convalidated AS valid FROM pg_constraint
        WHERE conrelid='public.foreign_currency_transfer_records'::regclass AND contype='c'
          AND conname='foreign_currency_transfer_records_rate_target_per_source_check'`);
      assert.equal(rows.length,1);
      assert.equal(rows[0].valid,true);
      return rows[0];
    };
    // Rehearse fresh FX installation on the proved 001–012 source before seeding.
    // Both paths below must roll back and leave the subsequent upgrade independent.
    const releaseRollback=new Error('Intentional disposable release rollback');
    const baseline=await pool.query('SELECT name,checksum FROM public.expenseer_migrations ORDER BY name');
    await assert.rejects(inTransaction(pool,async client=>{
      await client.query(accountReleaseSql);
      await client.query(rateForwardSql);
    }),{code:'42P01'});
    let freshRateDefinition:string|undefined;
    let fxReference:Awaited<ReturnType<typeof buildFxCatalogReference>>|undefined;
    await assert.rejects(inTransaction(pool,async client=>{
      fxReference=await buildFxCatalogReference(client,[accountReleaseSql,transferReleaseSql,rateForwardSql]);
      freshRateDefinition=(await readRateCheck(client)).definition;
      throw releaseRollback;
    }),error=>error===releaseRollback);
    assert.ok(freshRateDefinition);
    assert.ok(fxReference);
    const trustedFxReference=fxReference;
    const attest=(db:typeof pool)=>inTransaction(db,client=>attestFxCatalog(client,trustedFxReference,db===restored),true);
    await assert.rejects(attest(pool),{message:'FX critical catalog mismatch.'});
    const {rows:[absentFx]}=await pool.query(`SELECT
      to_regclass('public.foreign_currency_accounts') IS NULL AS accounts,
      to_regclass('public.foreign_currency_transfer_records') IS NULL AS transfers`);
    assert.deepEqual(absentFx,{accounts:true,transfers:true});
    assert.deepEqual((await pool.query('SELECT name,checksum FROM public.expenseer_migrations ORDER BY name')).rows,baseline.rows);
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
    await verifyManagedPreviewAdmission(pool,'without-receipt');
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
    const legacyRateCheck=await readRateCheck(pool);
    assert.notEqual(legacyRateCheck.definition,freshRateDefinition);
    // A failed forward transaction restores the populated 014 constraint and its identity.
    await assert.rejects(inTransaction(pool,async client=>{
      await client.query(rateForwardSql);
      assert.equal((await readRateCheck(client)).definition,freshRateDefinition);
      throw releaseRollback;
    }),error=>error===releaseRollback);
    assert.deepEqual(await readRateCheck(pool),legacyRateCheck);
    assert.equal(await pairs.exportJson(first.scope),before);
    assert.equal(await pairs.exportJson(second.scope),otherBefore);
    // The fixture owns a private receipt namespace. No runtime gets a grant.
    await pool.query(`CREATE SCHEMA fx_rate_rehearsal;
      REVOKE ALL ON SCHEMA fx_rate_rehearsal FROM PUBLIC;
      CREATE TABLE fx_rate_rehearsal.receipts (
        release_id text PRIMARY KEY, script_hash text NOT NULL, predecessor_hash text NOT NULL,
        preimage_hash text NOT NULL, postimage_hash text NOT NULL
      );
      REVOKE ALL ON fx_rate_rehearsal.receipts FROM PUBLIC;
      CREATE FUNCTION fx_rate_rehearsal.fail_receipt() RETURNS trigger LANGUAGE plpgsql AS $body$
        BEGIN RAISE EXCEPTION 'Synthetic receipt write fault' USING ERRCODE='P0001'; END; $body$;
      REVOKE ALL ON FUNCTION fx_rate_rehearsal.fail_receipt() FROM PUBLIC;
      CREATE TRIGGER fail_receipt BEFORE INSERT ON fx_rate_rehearsal.receipts
        FOR EACH ROW EXECUTE FUNCTION fx_rate_rehearsal.fail_receipt()`);
    const release=()=>applyRateForwardWithReceipt(pool,'disposable-rate-forward');
    await assert.rejects(release(),{code:'P0001',message:'Synthetic receipt write fault'});
    assert.deepEqual(await readRateCheck(pool),legacyRateCheck);
    assert.equal((await pool.query('SELECT 1 FROM fx_rate_rehearsal.receipts')).rowCount,0);
    await pool.query('DROP TRIGGER fail_receipt ON fx_rate_rehearsal.receipts; DROP FUNCTION fx_rate_rehearsal.fail_receipt()');
    assert.equal(await release(),'applied');
    const appliedRateCheck=await readRateCheck(pool);
    assert.equal(await release(),'already-applied');
    assert.deepEqual(await readRateCheck(pool),appliedRateCheck);
    const {rows:receiptRows}=await pool.query('SELECT * FROM fx_rate_rehearsal.receipts ORDER BY release_id');
    assert.equal(receiptRows.length,1);
    const receiptHash=receiptRows[0].script_hash;
    await pool.query("UPDATE fx_rate_rehearsal.receipts SET script_hash=repeat('0',64)");
    await assert.rejects(release(),{message:'Rate receipt and catalog disagree.'});
    assert.deepEqual(await readRateCheck(pool),appliedRateCheck);
    await pool.query('UPDATE fx_rate_rehearsal.receipts SET script_hash=$1',[receiptHash]);
    assert.equal(await release(),'already-applied');
    await pool.query(`ALTER TABLE ONLY public.foreign_currency_transfer_records
      RENAME CONSTRAINT foreign_currency_transfer_records_rate_target_per_source_check TO synthetic_rate_check_drift`);
    await assert.rejects(release(),{message:'Expected exact rate CHECK catalog identity.'});
    await pool.query(`ALTER TABLE ONLY public.foreign_currency_transfer_records
      RENAME CONSTRAINT synthetic_rate_check_drift TO foreign_currency_transfer_records_rate_target_per_source_check`);
    assert.deepEqual(await readRateCheck(pool),appliedRateCheck);
    assert.equal(appliedRateCheck.definition,freshRateDefinition);
    // Applying the raw follow-up again rebuilds the constraint. A future
    // release runner needs a receipt instead of treating this file as a no-op.
    await assert.rejects(inTransaction(pool,async client=>{
      await client.query(rateForwardSql);
      const repeated=await readRateCheck(client);
      assert.equal(repeated.definition,appliedRateCheck.definition);
      assert.notEqual(repeated.oid,appliedRateCheck.oid);
      throw releaseRollback;
    }),error=>error===releaseRollback);
    assert.deepEqual(await readRateCheck(pool),appliedRateCheck);
    assert.deepEqual((await pool.query('SELECT name,checksum FROM public.expenseer_migrations ORDER BY name')).rows,baseline.rows);
    await verifyManagedPreviewAdmission(pool,'with-receipt');
    const attested={criticalCatalogAttested:true,releaseReady:false};
    assert.deepEqual(await attest(pool),attested);
    const denialChecks=[
      ["ALTER TABLE public.foreign_currency_transfer_records DISABLE TRIGGER reject_foreign_currency_transfer_truncate",
        'FX critical catalog mismatch.'],
      ["GRANT SELECT (rate_target_per_source) ON public.foreign_currency_transfer_records TO expenseer_preview_runtime",
        'FX critical catalog mismatch.'],
      ["UPDATE fx_rate_rehearsal.receipts SET postimage_hash=repeat('0',64)",
        'FX rate receipt or CHECK postimage mismatch.'],
    ] as const;
    for(const [tamper,message] of denialChecks){
      await assert.rejects(inTransaction(pool,async client=>{
        await client.query(tamper);
        await attestFxCatalog(client,trustedFxReference);
        assert.fail('Tampered FX attestation unexpectedly succeeded.');
      }),{message});
    }
    assert.deepEqual(await attest(pool),attested);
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
    await verifyManagedPreviewAdmission(restored,'restored-receipt');
    // Exact observed pair only. Test the structural guard independently of hash pins.
    await assert.rejects(inTransaction(restored,client=>attestFxCatalog(client,trustedFxReference),true),
      {message:'FX rate receipt or CHECK postimage mismatch.'});
    assert.equal(await inTransaction(pool,isRestoredFxAttestationContext,true),false);
    assert.equal(await inTransaction(restored,isRestoredFxAttestationContext,true),true);
    await inTransaction(restored,async client=>{
      const {rows}=await client.query<{tree:string}>(`SELECT conbin::text AS tree FROM pg_constraint
        WHERE conrelid='public.foreign_currency_transfer_records'::regclass
          AND conname='foreign_currency_transfer_records_rate_target_per_source_check' AND contype='c' AND convalidated`);
      assert.equal(rows.length,1);
      const expected=trustedFxReference.postimageTree, actual=rows[0].tree;
      const sourceTokens=[...expected.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]()]|[^\s{}[\]()]+/g)];
      const tokens=[...actual.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]()]|[^\s{}[\]()]+/g)];
      const replace=(index:number,value:string)=>actual.slice(0,tokens[index].index)+value
        +actual.slice(tokens[index].index+tokens[index][0].length);
      assert.equal(exactFixtureFuncformatDelta(expected,actual),true);
      assert.equal(matchesObservedRestoredFxPostimage(expected,actual),true);
      assert.equal(exactFixtureFuncformatDelta(expected,replace(447,'9')),false);
      const other=tokens.findIndex((token,index)=>index>0 && tokens[index-1][0]===':funcid' && /^[0-9]+$/.test(token[0]));
      assert.ok(other>0 && other!==447);
      const otherChanged=replace(other,'0');
      assert.equal(otherChanged!==actual,true);
      const expectedOther=expected.slice(0,sourceTokens[other].index)+'0'
        +expected.slice(sourceTokens[other].index+sourceTokens[other][0].length);
      assert.equal(expectedOther!==expected,true);
      assert.equal(exactFixtureFuncformatDelta(expected,expectedOther),false);
      assert.equal(exactFixtureFuncformatDelta(expected,otherChanged),false);
      assert.equal(matchesObservedRestoredFxPostimage(expected,otherChanged),false);
      // A different valid display enum still fails the exact observed hash pair.
      const alternate=['0','1','2','3'].find(value=>value!==tokens[447][0] && value!==sourceTokens[447][0]);
      assert.ok(alternate);
      assert.equal(exactFixtureFuncformatDelta(expected,replace(447,alternate)),true);
      assert.equal(matchesObservedRestoredFxPostimage(expected,replace(447,alternate)),false);
      assert.equal(matchesObservedRestoredFxPostimage(expected,actual+' '),false);
      assert.equal(exactFixtureFuncformatDelta(expected,actual+' '),false);
    },true);
    assert.deepEqual(await attest(restored),{...attested,postimageEvidence:'restore-fixture-funcformat-pair'});
    console.log('PASS FX restored fixture exact funcformat hash-pair policy; raw mismatch retained; releaseReady=false');
    assert.deepEqual((await restored.query('SELECT * FROM fx_rate_rehearsal.receipts ORDER BY release_id')).rows,receiptRows);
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
      const rateFixtureId=pair.id;
      const firstActor=first.scope;
      // public is fixed by the metadata query. Pair independently of ordering.
      const key=(row:{relname:string;conname:string})=>JSON.stringify([row.relname,row.conname]);
      const before=new Map(sourceMetadata.constraints.map(row=>[key(row),row]));
      const after=new Map(restoredMetadata.constraints.map(row=>[key(row),row]));
      const keys=[...new Set([...before.keys(),...after.keys()])].sort();
      const duplicate=before.size!==sourceMetadata.constraints.length||after.size!==restoredMetadata.constraints.length;
      if(duplicate) console.log('BACKUP_PAIRS unavailable=true');
      else{
        const mismatches=keys.filter(id=>!isDeepStrictEqual(before.get(id),after.get(id)));
        const unpaired=mismatches.filter(id=>!before.has(id)||!after.has(id));
        console.log('BACKUP_PAIRS count='+mismatches.length+' unpaired='+unpaired.length);
        const id=mismatches.find(value=>before.has(value)&&after.has(value));
        const pair=id===undefined?undefined:before.get(id);
        if(pair){
          try{
            type Check={
              columns:string[]; tree:string; operator_ids:(string|null)[]; function_ids:(string|null)[]; type_ids:(string|null)[];
            };
            const readCheck=async(db:typeof pool)=>inTransaction(db,async client=>{
              await client.query('SET LOCAL search_path TO pg_catalog,public');
              const {rows}=await client.query<Check>(`SELECT x.conbin::text AS tree,ARRAY(
                SELECT a.attname::text FROM unnest(x.conkey) WITH ORDINALITY k(attnum,ord)
                JOIN pg_attribute a ON a.attrelid=x.conrelid AND a.attnum=k.attnum ORDER BY k.ord
              ) AS columns,ident.operator_ids,ident.function_ids,ident.type_ids
              FROM pg_constraint x JOIN pg_class c ON c.oid=x.conrelid
              CROSS JOIN LATERAL (
                SELECT coalesce(array_agg(m[1]||':'||CASE WHEN m[2]='0' THEN 'none' ELSE obj.identity END ORDER BY ord)
                    FILTER (WHERE m[1]='opno'),ARRAY[]::text[]) AS operator_ids,
                  coalesce(array_agg(m[1]||':'||CASE WHEN m[2]='0' THEN 'none' ELSE obj.identity END ORDER BY ord)
                    FILTER (WHERE m[1] IN ('opfuncid','funcid')),ARRAY[]::text[]) AS function_ids,
                  coalesce(array_agg(m[1]||':'||CASE WHEN m[2]='0' THEN 'none' ELSE obj.identity END ORDER BY ord)
                    FILTER (WHERE m[1] NOT IN ('opno','opfuncid','funcid')),ARRAY[]::text[]) AS type_ids
                FROM regexp_matches(x.conbin::text,
                  ':(opno|opfuncid|funcid|consttype|vartype|resulttype|opresulttype|funcresulttype) ([0-9]+)', 'g')
                  WITH ORDINALITY AS t(m,ord)
                LEFT JOIN LATERAL pg_identify_object(
                  CASE WHEN m[1]='opno' THEN 'pg_operator'::regclass
                    WHEN m[1] IN ('opfuncid','funcid') THEN 'pg_proc'::regclass ELSE 'pg_type'::regclass END,
                  nullif(m[2],'0')::oid,0) obj ON true
              ) ident
              WHERE c.relnamespace='public'::regnamespace AND c.relname=$1 AND x.conname=$2 AND x.contype='c'
                AND 1=(SELECT count(*) FROM pg_constraint other
                  WHERE other.conrelid=x.conrelid AND other.contype='c' AND other.conkey=x.conkey)`,[pair.relname,pair.conname]);
              return rows.length===1?rows[0]:undefined;
            },true);
            const [left,right]=await Promise.all([readCheck(pool),readCheck(restored)]);
            if(!left||!right) console.log('BACKUP_CHECK alias=unknown category=unknown operatorsEqual=false functionsEqual=false typesEqual=false');
            else {
              // Static migration aliases. An ordered signature must identify
              // exactly one deployed CHECK on the table and one reviewed predicate.
              const aliases:Record<string,string>={
                'foreign_currency_accounts:name':'account-name',
                'foreign_currency_accounts:kind':'account-kind',
                'foreign_currency_accounts:opening_minor':'account-opening',
                'foreign_currency_accounts:version':'account-version',
                'foreign_currency_release_permits:export_contract':'account-permit-version',
                'foreign_currency_units:code,minor_digits':'unit-precision',
                'foreign_currency_transfer_release_permits:account_export_contract':'transfer-account-permit',
                'foreign_currency_transfer_release_permits:export_contract':'transfer-permit-version',
                'foreign_currency_transfer_records:export_contract':'transfer-contract',
                'foreign_currency_transfer_records:source_digits':'transfer-source-digits',
                'foreign_currency_transfer_records:target_digits':'transfer-target-digits',
                'foreign_currency_transfer_records:debit_minor':'transfer-debit',
                'foreign_currency_transfer_records:credit_minor':'transfer-credit',
                'foreign_currency_transfer_records:rate_target_per_source':'transfer-rate',
                'foreign_currency_transfer_records:source_id,target_id,source_currency,target_currency':'transfer-distinct',
                'foreign_currency_transfer_records:occurred_at,recorded_at':'transfer-finite-dates',
                'foreign_currency_transfer_records:credit_minor,source_factor,debit_minor,rate_target_per_source,target_factor':'transfer-rounding-range',
                'foreign_currency_transfer_records:rounded,credit_minor,source_factor,debit_minor,rate_target_per_source,target_factor':'transfer-rounded-flag',
              };
              const alias=isDeepStrictEqual(left.columns,right.columns)
                ? aliases[pair.relname+':'+left.columns.join(',')]??'unknown':'unknown';
              const tokens=(tree:string)=>tree.match(/"(?:\\.|[^"\\])*"|[{}[\]()]|[^\s{}[\]()]+/g)??[];
              const a=tokens(left.tree),b=tokens(right.tree);
              const first=a.findIndex((value,i)=>value!==b[i]);
              const field=first<0?'':a.slice(0,first+1).reverse().find(value=>value.startsWith(':'))??'';
              const tag=first<0?a.length!==b.length:a[first-1]==='{'||b[first-1]==='{';
              const category=first<0&&!tag?'unknown':tag?'structure':
                [':opno',':opfuncid',':funcid',':consttype',':vartype',':resulttype',':opresulttype',':funcresulttype'].includes(field)?'identity':
                [':constvalue',':constisnull'].includes(field)?'constant':
                [':location',':stmt_location'].includes(field)?'location':
                [':coerceformat',':relabelformat',':funcformat',':boolop'].includes(field)?'coercion-or-boolean':'other';
              const identityEqual=(x:(string|null)[],y:(string|null)[])=>!x.includes(null)&&!y.includes(null)&&isDeepStrictEqual(x,y);
              console.log('BACKUP_CHECK alias='+alias+' category='+category+
                ' operatorsEqual='+identityEqual(left.operator_ids,right.operator_ids)+
                ' functionsEqual='+identityEqual(left.function_ids,right.function_ids)+
                ' typesEqual='+identityEqual(left.type_ids,right.type_ids));
              if(mismatches.length===1&&unpaired.length===0&&alias==='transfer-rate'
                  &&pair.relname==='foreign_currency_transfer_records'
                  &&pair.conname==='foreign_currency_transfer_records_rate_target_per_source_check'){
                const allowedTags=new Set(['BOOLEXPR','OPEXPR','FUNCEXPR','RELABELTYPE','COERCEVIAIO','CONST','VAR']);
                const tokenLabel=(items:string[],index:number)=>{
                  const value=items[index];
                  if(value===undefined)return 'end';
                  if(value==='{')return 'node-open';
                  if(value==='}')return 'node-close';
                  if(value==='('||value===')'||value==='['||value===']')return 'group';
                  if(items[index-1]==='{')return allowedTags.has(value)?value:'other-node';
                  return value.startsWith(':')?'field':'atom';
                };
                const offset=first<0?Math.min(a.length,b.length):first;
                if(first>=0||a.length!==b.length){
                  console.log('BACKUP_RATE_STRUCTURE source='+tokenLabel(a,offset)+' restored='+tokenLabel(b,offset));
                }else console.log('BACKUP_RATE_STRUCTURE source=same restored=same');

                // Use the already-qualified synthetic pair so all account,
                // tenant, permit, precision and time fields stay valid.
                const cases=[
                  ['minimum-text','1','-100','1000',false,'accept'],
                  ['minimum-positive','0.000000000001','-100000000000000','1000',false,'accept'],
                  ['maximum-length','999999999.999999999999','-100','1000000000000',true,'accept'],
                  ['integer-overflow','1000000000','-100','1000000000000',false,'reject'],
                  ['fraction-overflow','1.0000000000000','-100','1000',false,'reject'],
                  ['leading-zero','01','-100','1000',false,'reject'],
                  ['exponent','1e0','-100','1000',false,'reject'],
                  ['trailing-newline','1\n','-100','1000',false,'reject'],
                  // Zero cannot satisfy positive credit and rounding together.
                  // Only a violation attributed to the rate CHECK counts.
                  ['zero','0','-100','1',true,'reject'],
                ] as const;
                const accepted=Symbol('rollback accepted probe');
                async function probe(db:typeof pool,rate:string,debit:string,credit:string,rounded:boolean){
                  try{
                    await inTransaction(db,async client=>{
                      const result=await client.query(`INSERT INTO public.foreign_currency_transfer_records
                        (workspace_id,owner_user_id,id,source_id,target_id,source_currency,target_currency,source_digits,
                         target_digits,debit_minor,credit_minor,rate_target_per_source,rounded,occurred_at,recorded_at,export_contract)
                        SELECT workspace_id,owner_user_id,$3,source_id,target_id,source_currency,target_currency,source_digits,
                         target_digits,$4,$5,$6,$7,occurred_at,recorded_at,export_contract
                        FROM public.foreign_currency_transfer_records WHERE workspace_id=$1 AND id=$2`,[firstActor.workspaceId,rateFixtureId,randomUUID(),debit,credit,rate,rounded]);
                      if(result.rowCount!==1)throw new Error('Synthetic rate fixture unavailable');
                      throw accepted;
                    });
                    return 'inconclusive';
                  }catch(error){
                    if(error===accepted)return 'accept';
                    if(error&&typeof error==='object'&&'code' in error&&error.code==='23514'
                        &&'schema' in error&&error.schema==='public'
                        &&'table' in error&&error.table==='foreign_currency_transfer_records'
                        &&'constraint' in error&&error.constraint==='foreign_currency_transfer_records_rate_target_per_source_check'){
                      return 'reject';
                    }
                    return 'inconclusive';
                  }
                }
                for(const [label,rate,debit,credit,rounded,expected] of cases){
                  const [sourceOutcome,restoredOutcome]=await Promise.all([
                    probe(pool,rate,debit,credit,rounded),probe(restored,rate,debit,credit,rounded),
                  ]);
                  console.log('BACKUP_RATE_CASE case='+label+' expected='+expected+
                    ' source='+sourceOutcome+' restored='+restoredOutcome);
                }
              }

            }
          }catch{console.log('BACKUP_CHECK alias=unknown category=unknown operatorsEqual=false functionsEqual=false typesEqual=false');}
        }
      }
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
