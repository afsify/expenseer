import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { consumeToken, register } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { createTransaction, dashboard } from '../server/ledger.ts';
import { readCategoryReport } from '../server/m2/category-query.ts';
import { readPersonalCsv } from '../server/m2/personal-export.ts';
import { readPersonalXlsx } from '../server/m3/personal-xlsx.ts';
import { readPersonalCurrencyJson } from '../server/m4/personal-currency-export.ts';
import { foreignCurrencyTransferRecords } from '../server/m4/foreign-currency-transfers.ts';
import { foreignCurrencyAccounts } from '../server/m4/foreign-currency-accounts.ts';
import { migrate } from '../server/migrate.ts';
import { migrationNames, migrationHealth } from '../server/migration-readiness.ts';
import { createAccount, createCategory } from '../server/model.ts';
import type { Scope } from '../server/model.ts';

test('prospective real foreign pair records, atomic v3 export and protected v2/INR invariants', async () => {
  assert.equal(process.env.CI, 'true');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.GITHUB_REF, 'refs/heads/m4-real-currency-transfer-records-qualification');
  assert.equal(process.env.GITHUB_REF_TYPE, 'branch');
  assert.equal(process.env.EXPENSEER_CI_M4_REAL_TRANSFER_RECORDS, '1');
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
    const baselineMigration = (await pool.query('SELECT name,checksum FROM public.expenseer_migrations ORDER BY name')).rows;

    async function owner(n: number): Promise<Scope> {
      const email = 'm4-real-release-' + randomUUID() + '@example.test';
      const issued = await register(pool, { email, password: randomUUID(), name: 'Fictional release owner ' + n }, true);
      assert.ok(issued.localToken);
      await consumeToken(pool, 'verify', issued.localToken);
      const { rows: [scope] } = await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId",m.user_id AS "userId"
        FROM public.memberships m JOIN public.users u ON u.id=m.user_id WHERE u.email=$1 AND u.verified_at IS NOT NULL`, [email]);
      assert.ok(scope);
      return scope;
    }
    const first=await owner(1), second=await owner(2), denied=await owner(3), admin=await owner(4), ordinary=await owner(5);
    const cash=await inTransaction(pool,client=>createAccount(client,first.workspaceId,{name:'Fictional INR cash',kind:'cash',opening:'75.00'}));
    const category=await inTransaction(pool,client=>createCategory(client,first.workspaceId,{name:'Fictional INR expense',kind:'expense'}));
    await inTransaction(pool,client=>createTransaction(client,first.workspaceId,{kind:'expense',accountId:cash.id,categoryId:category.id,
      amount:'2.05',occurredAt:'2026-08-01T00:00:00+05:30',notes:'Fictional INR expense'}));
    const range={from:'2026-08-01T00:00:00+05:30',to:'2026-09-01T00:00:00+05:30'};
    const before=await dashboard(pool,first.workspaceId,'2026-08');
    const report=await readCategoryReport(pool,first,range);
    const csv=await readPersonalCsv(pool,first),xlsx=await readPersonalXlsx(pool,first);
    const ordinaryCsv=await readPersonalCsv(pool,ordinary),ordinaryXlsx=await readPersonalXlsx(pool,ordinary);
    assert.equal(before.netBalancePaise,'7295');
    const sql=async(filename:string)=>readFile(new URL('../server/m4/release/'+filename,import.meta.url),'utf8');
    const up13=await sql('013_foreign_currency_accounts.up.sql');
    const up14=await sql('014_foreign_currency_transfers.up.sql'), down14=await sql('014_foreign_currency_transfers.down.sql');
    const apply=(ddl:string)=>inTransaction(pool,async client=>{await client.query(ddl);});
    await assert.rejects(apply(up14),{code:'P0001'});
    const release2={enabled:true,exportContract:'personal-currency-v2'}, release3={enabled:true,exportContract:'personal-currency-v3'};
    const accounts=foreignCurrencyAccounts(pool,release2), pairs=foreignCurrencyTransferRecords(pool,release3);
    await assert.rejects(pairs.exportJson(first),{code:'not_found'});
    await apply(up13);
    assert.equal(await readPersonalCsv(pool,first),csv);
    assert.deepEqual(await readPersonalXlsx(pool,first),xlsx);
    const accountPermit=(scope:Scope)=>pool.query(`INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract)
      VALUES($1,$2,'personal-currency-v2')`,[scope.workspaceId,scope.userId]);
    for(const scope of [first,second,denied,admin]) await accountPermit(scope);
    const opening=(scope:Scope,name:string,currencyCode:string,openingAmount:string)=>accounts.create(scope,{id:randomUUID(),name,currencyCode,openingAmount,kind:'cash'});
    const usd=await opening(first,'=2+2','USD','100.00');
    const kwd=await opening(first,'Fictional KWD','KWD','-0.001');
    const jpy=await opening(first,'Fictional JPY','JPY','9000000000000000');
    const same=await opening(first,'Fictional other USD','USD','0.00');
    const archived=await opening(first,'Fictional archived EUR','EUR','0.00');
    await pool.query('UPDATE public.foreign_currency_accounts SET archived_at=now(),version=2 WHERE workspace_id=$1 AND id=$2',[first.workspaceId,archived.id]);
    const otherUsd=await opening(second,'Fictional second USD','USD','12.00');
    const otherKwd=await opening(second,'Fictional second KWD','KWD','0.000');
    const v2Before=await readPersonalCurrencyJson(pool,first,release2);
    const otherV2=await readPersonalCurrencyJson(pool,second,release2);
    await assert.rejects(pairs.exportJson(first),{code:'not_found'});
    await apply(up14);
    assert.equal(await readPersonalCurrencyJson(pool,first,release2),v2Before);
    assert.deepEqual(await migrate(pool),[]);
    assert.deepEqual((await pool.query('SELECT name,checksum FROM public.expenseer_migrations ORDER BY name')).rows,baselineMigration);
    assert.equal((await migrationHealth(query=>pool.query<{name:string}>(query))).status,200);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.foreign_currency_transfer_release_permits')).rows[0].count,0);
    const grants=await pool.query(`SELECT count(*)::int AS count FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
      WHERE c.relnamespace='public'::regnamespace AND c.relname IN ('foreign_currency_transfer_release_permits','foreign_currency_transfer_records','foreign_currency_transfer_legs') AND acl.grantee=0`);
    assert.equal(grants.rows[0].count,0);
    await apply(down14);
    assert.equal((await pool.query("SELECT to_regclass('public.foreign_currency_transfer_records') AS relation")).rows[0].relation,null);
    assert.equal(await readPersonalCurrencyJson(pool,first,release2),v2Before);
    await apply(up14);
    await assert.rejects(pairs.exportJson(first),{code:'not_found'});
    const transferPermit=(scope:Scope)=>pool.query(`INSERT INTO public.foreign_currency_transfer_release_permits(workspace_id,owner_user_id,export_contract)
      VALUES($1,$2,'personal-currency-v3')`,[scope.workspaceId,scope.userId]);
    await assert.rejects(transferPermit(ordinary),{code:'23503'});
    await assert.rejects(transferPermit({workspaceId:first.workspaceId,userId:second.userId}),{code:'23503'});
    for(const scope of [first,second,admin]) await transferPermit(scope);
    await pool.query('INSERT INTO public.operational_admins(user_id) VALUES ($1)',[admin.userId]);
    await assert.rejects(apply(down14),{code:'23514'});
    await assert.rejects(foreignCurrencyTransferRecords(pool).exportJson(first),{code:'not_found'});
    await assert.rejects(foreignCurrencyTransferRecords(pool,release2).exportJson(first),{code:'not_found'});
    await assert.rejects(pairs.exportJson(denied),{code:'not_found'});
    await assert.rejects(pairs.exportJson(admin),{code:'not_found'});
    await assert.rejects(pairs.exportJson({workspaceId:first.workspaceId,userId:second.userId}),{code:'not_found'});
    const v3Empty=JSON.parse(await pairs.exportJson(first));
    assert.deepEqual(v3Empty.foreignTransferRecords,[]);
    assert.equal(await readPersonalCurrencyJson(pool,first,release2),v2Before);
    assert.equal(v3Empty.foreignAccountProjections.length,5);
    const occurredAt='2026-08-01T00:00:00+05:30';
    const input={id:randomUUID(),sourceId:usd.id,targetId:kwd.id,sourceAmount:'12.05',confirmedTargetAmount:'1.506',
      rateTargetMajorPerSourceMajor:'0.125',occurredAt};
    await assert.rejects(pairs.record(denied,input),{code:'not_found'});
    await assert.rejects(pairs.record(first,{...input,id:randomUUID(),sourceId:otherUsd.id}),{code:'not_found'});
    await assert.rejects(pairs.record(first,{...input,id:randomUUID(),targetId:cash.id}),{code:'not_found'});
    await assert.rejects(pairs.record(first,{...input,id:randomUUID(),targetId:same.id}),{code:'currency_mismatch'});
    await assert.rejects(pairs.record(first,{...input,id:randomUUID(),targetId:usd.id}),{code:'invalid_input'});
    await assert.rejects(pairs.record(first,{...input,id:randomUUID(),targetId:archived.id,confirmedTargetAmount:'1.51'}),{code:'archived_account'});
    for(const bad of [{sourceAmount:'0'},{sourceAmount:'-1'},{confirmedTargetAmount:'1.507'},{rateTargetMajorPerSourceMajor:'0'},
      {rateTargetMajorPerSourceMajor:'1e3'}]) await assert.rejects(pairs.record(first,{...input,...bad,id:randomUUID()}),{code:'invalid_fx_quote'});
    await assert.rejects(pairs.record(first,{...input,id:randomUUID(),occurredAt:'bad'}),{code:'invalid_input'});
    assert.deepEqual((await pairs.overview(first)).items,[]);

    const [record,replay]=await Promise.all([pairs.record(first,input),pairs.record(first,input)]);
    assert.deepEqual(record,replay);
    const {recordedAt,...receipt}=record;
    assert.equal(new Date(recordedAt).toISOString(),recordedAt);
    assert.deepEqual(receipt,{id:input.id,sourceId:usd.id,targetId:kwd.id,sourceCurrency:'USD',targetCurrency:'KWD',
      sourceDigits:2,targetDigits:3,debitMinor:'-1205',creditMinor:'1506',rateTargetMajorPerSourceMajor:'0.125',
      rounded:true,occurredAt:'2026-07-31T18:30:00.000Z'});
    await assert.rejects(pairs.record(first,{...input,rateTargetMajorPerSourceMajor:'0.126',confirmedTargetAmount:'1.518'}),{code:'idempotency_mismatch'});
    const tie=await pairs.record(first,{id:randomUUID(),sourceId:jpy.id,targetId:usd.id,sourceAmount:'1',confirmedTargetAmount:'0.01',
      rateTargetMajorPerSourceMajor:'0.005',occurredAt});
    assert.deepEqual([tie.sourceCurrency,tie.targetCurrency,tie.debitMinor,tie.creditMinor,tie.rounded],['JPY','USD','-1','1',true]);
    assert.deepEqual(await pairs.read(first,record.id),record);
    await assert.rejects(pairs.read(second,record.id),{code:'not_found'});
    assert.equal(await readPersonalCurrencyJson(pool,second,release2),otherV2);
    await assert.rejects(readPersonalCurrencyJson(pool,first,release2),{code:'currency_v3_export_required'});
    await assert.rejects(readPersonalCsv(pool,first),{code:'currency_export_required'});
    await assert.rejects(readPersonalXlsx(pool,first),{code:'currency_export_required'});
    await assert.rejects(opening(first,'Fictional withheld new account','EUR','1.00'),{code:'currency_v3_export_required'});
    assert.equal((await accounts.list(first)).length,5);

    const bytes=await pairs.exportJson(first), document=JSON.parse(bytes);
    assert.equal(bytes,await pairs.exportJson(first));
    assert.deepEqual(Object.keys(document),['format','inrLedger','foreignOpeningAccounts','foreignTransferRecords','foreignAccountProjections']);
    assert.equal(document.format,'personal-currency-v3');
    assert.deepEqual(document.inrLedger,JSON.parse(v2Before).inrLedger);
    assert.deepEqual(document.foreignOpeningAccounts,JSON.parse(v2Before).foreignOpeningAccounts);
    const expectedPairs=[record,tie].sort((a,b)=>a.id.localeCompare(b.id));
    assert.deepEqual(document.foreignTransferRecords,expectedPairs);
    const overview=await pairs.overview(first);
    assert.deepEqual(overview.items,expectedPairs);
    assert.deepEqual(overview.projections,document.foreignAccountProjections);
    const projection=(id:string)=>overview.projections.find(row=>row.accountId===id);
    assert.deepEqual(projection(usd.id),{accountId:usd.id,currencyCode:'USD',minorDigits:2,openingMinor:'10000',transferDeltaMinor:'-1204',projectedMinor:'8796'});
    assert.deepEqual(projection(kwd.id),{accountId:kwd.id,currencyCode:'KWD',minorDigits:3,openingMinor:'-1',transferDeltaMinor:'1506',projectedMinor:'1505'});
    assert.deepEqual(projection(jpy.id),{accountId:jpy.id,currencyCode:'JPY',minorDigits:0,openingMinor:'9000000000000000',transferDeltaMinor:'-1',projectedMinor:'8999999999999999'});
    assert.deepEqual(projection(same.id)?.transferDeltaMinor,'0');
    const {rows:ledgerLegs}=await pool.query(`SELECT transfer_id AS "transferId",account_id AS "accountId",currency_code AS "currencyCode",
      minor_digits AS "minorDigits",signed_minor::text AS "signedMinor" FROM public.foreign_currency_transfer_legs WHERE workspace_id=$1`,[first.workspaceId]);
    assert.equal(ledgerLegs.length,4);
    for(const row of expectedPairs) {
      assert.ok(ledgerLegs.some(leg=>leg.transferId===row.id&&leg.accountId===row.sourceId&&leg.currencyCode===row.sourceCurrency&&leg.minorDigits===row.sourceDigits&&leg.signedMinor===row.debitMinor));
      assert.ok(ledgerLegs.some(leg=>leg.transferId===row.id&&leg.accountId===row.targetId&&leg.currencyCode===row.targetCurrency&&leg.minorDigits===row.targetDigits&&leg.signedMinor===row.creditMinor));
    }
    assert.ok(!bytes.includes(first.workspaceId)&&!bytes.includes(first.userId)&&!bytes.includes(otherUsd.id));
    const other=await pairs.record(second,{id:record.id,sourceId:otherUsd.id,targetId:otherKwd.id,sourceAmount:'1.00',
      confirmedTargetAmount:'1.000',rateTargetMajorPerSourceMajor:'1',occurredAt});
    assert.equal(other.id,record.id);
    assert.deepEqual(await pairs.read(second,record.id),other);
    assert.deepEqual(await pairs.read(first,record.id),record);
    assert.deepEqual((await pairs.overview(second)).items,[other]);
    assert.equal(await pairs.exportJson(first),bytes);
    assert.equal(await readPersonalCsv(pool,ordinary),ordinaryCsv);
    assert.deepEqual(await readPersonalXlsx(pool,ordinary),ordinaryXlsx);
    assert.deepEqual(await dashboard(pool,first.workspaceId,'2026-08'),before);
    assert.deepEqual(await readCategoryReport(pool,first,range),report);
    assert.deepEqual((await pool.query('SELECT name,checksum FROM public.expenseer_migrations ORDER BY name')).rows,baselineMigration);

    const direct=(scope:Scope,targetId:string,credit:string)=>pool.query(`INSERT INTO public.foreign_currency_transfer_records
      (workspace_id,owner_user_id,id,source_id,target_id,source_currency,target_currency,source_digits,target_digits,debit_minor,credit_minor,
       rate_target_per_source,rounded,occurred_at)
      VALUES($1,$2,$3,$4,$5,'USD','KWD',2,3,-100,$6,'1',false,$7)`,
      [scope.workspaceId,scope.userId,randomUUID(),usd.id,targetId,credit,occurredAt]);
    await assert.rejects(direct(first,kwd.id,'1001'),{code:'23514'});
    await assert.rejects(direct(first,otherKwd.id,'1000'),{code:'23503'});
    await assert.rejects(pool.query('UPDATE public.foreign_currency_transfer_records SET credit_minor=credit_minor WHERE workspace_id=$1',[first.workspaceId]),{code:'23514'});
    await assert.rejects(pool.query('DELETE FROM public.foreign_currency_transfer_records WHERE workspace_id=$1',[first.workspaceId]),{code:'23514'});
    await assert.rejects(pool.query('TRUNCATE public.foreign_currency_transfer_records'),{code:'23514'});
    await assert.rejects(apply(down14),{code:'23514'});
    assert.equal(await pairs.exportJson(first),bytes);

    // Oversized legacy snapshot after a synthetic direct setup must abort the
    // attempted new pair in its own transaction, not merely reject its download.
    await pool.query(`INSERT INTO public.categories(workspace_id,id,name,kind)
      SELECT $1,gen_random_uuid(),'Fictional export bound '||n,'expense' FROM generate_series(1,1001) n`,[second.workspaceId]);
    const rejected=randomUUID();
    await assert.rejects(pairs.record(second,{id:rejected,sourceId:otherUsd.id,targetId:otherKwd.id,sourceAmount:'1.00',
      confirmedTargetAmount:'1.000',rateTargetMajorPerSourceMajor:'1',occurredAt}),{code:'currency_v3_export_unavailable'});
    await assert.rejects(pairs.read(second,rejected),{code:'not_found'});
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.foreign_currency_transfer_records WHERE workspace_id=$1',[second.workspaceId])).rows[0].count,1);
    await pool.query(`INSERT INTO public.foreign_currency_transfer_records
      (workspace_id,owner_user_id,id,source_id,target_id,source_currency,target_currency,source_digits,target_digits,debit_minor,credit_minor,
       rate_target_per_source,rounded,occurred_at)
      SELECT $1,$2,gen_random_uuid(),$3,$4,'USD','KWD',2,3,-100,1000,'1',false,$5 FROM generate_series(1,999)`,
      [first.workspaceId,first.userId,usd.id,kwd.id,occurredAt]);
    await assert.rejects(pairs.exportJson(first),{code:'currency_v3_export_unavailable'});
    await assert.rejects(pairs.overview(first),{code:'currency_v3_export_unavailable'});
    await assert.rejects(pairs.record(first,{...input,id:randomUUID()}),{code:'transfer_bound_exceeded'});
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.foreign_currency_transfer_records WHERE workspace_id=$1',[first.workspaceId])).rows[0].count,1001);
    assert.deepEqual(await dashboard(pool,first.workspaceId,'2026-08'),before);
  } finally { await pool.end(); }
});
