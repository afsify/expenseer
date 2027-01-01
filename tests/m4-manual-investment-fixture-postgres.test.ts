import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { register,consumeToken } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database,inTransaction } from '../server/db.ts';
import { dashboard } from '../server/ledger.ts';
import { readPersonalCsv } from '../server/m2/personal-export.ts';
import { readPersonalXlsx } from '../server/m3/personal-xlsx.ts';
import { readPersonalCurrencyJson } from '../server/m4/personal-currency-export.ts';
import { foreignCurrencyAccounts } from '../server/m4/foreign-currency-accounts.ts';
import { foreignCurrencyTransferRecords } from '../server/m4/foreign-currency-transfers.ts';
import { manualDebtFixture } from '../server/m4/manual-debt-fixture.ts';
import { manualInvestmentFixture } from '../server/m4/manual-investment-fixture.ts';
import { migrate } from '../server/migrate.ts';
import { createAccount } from '../server/model.ts';
import type { Scope } from '../server/model.ts';

test('manual investment fixture persistence, dated replay, export and mutually exclusive financial domains',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m4-manual-investment-storage-qualification');
  assert.equal(process.env.GITHUB_REF_TYPE,'branch');assert.equal(process.env.EXPENSEER_CI_M4_INVESTMENT_FIXTURE,'1');
  assert.equal(process.env.EXPENSEER_CI_M4_DEBT_FIXTURE,'1');
  const url=localDatabaseUrl(process.env.TEST_DATABASE_URL,'expenseer_test'),target=new URL(url);
  assert.equal(target.hostname,'127.0.0.1');assert.equal(target.port,'55432');assert.equal(target.username,'expenseer_test');
  assert.match(target.password,/^[A-F0-9]{48}$/);
  const pool=database(url);
  try{
    const identity=await pool.query(`SELECT current_database() AS database,current_user AS role,host(inet_server_addr()) AS host,
      inet_server_port() AS port,has_database_privilege(current_user,'expenseer_dev','CONNECT') AS dev_connect`);
    assert.deepEqual(identity.rows,[{database:'expenseer_test',role:'expenseer_test',host:'127.0.0.1',port:55432,dev_connect:false}]);
    assert.equal((await migrate(pool)).length,12);
    async function owner():Promise<Scope>{
      const email='m4-investment-fixture-'+randomUUID()+'@example.test';
      const issued=await register(pool,{email,password:randomUUID(),name:'Fictional valuation owner'},true);
      assert.ok(issued.localToken);await consumeToken(pool,'verify',issued.localToken);
      const {rows}=await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId",m.user_id AS "userId" FROM public.memberships m
        JOIN public.users u ON u.id=m.user_id WHERE u.email=$1 AND u.verified_at IS NOT NULL AND m.role='owner'`,[email]);
      assert.equal(rows.length,1);return rows[0];
    }
    const first=await owner(),second=await owner(),raceOwner=await owner(),fxOwner=await owner(),empty=await owner();
    await inTransaction(pool,c=>createAccount(c,first.workspaceId,{name:'Fictional INR cash',kind:'cash',opening:'75.00'}));
    const baseline=await dashboard(pool,first.workspaceId,'2026-08'),csv=await readPersonalCsv(pool,first),xlsx=await readPersonalXlsx(pool,first);
    const emptyCsv=await readPersonalCsv(pool,empty),emptyXlsx=await readPersonalXlsx(pool,empty);
    assert.equal(baseline.netBalancePaise,'7500');
    assert.equal((await pool.query("SELECT to_regnamespace('expenseer_investment_fixture') AS fixture")).rows[0].fixture,null);
    for(const rel of ['manual-debt-fixture.sql','manual-investment-fixture.sql']){
      const ddl=await readFile(new URL('../server/m4/'+rel,import.meta.url),'utf8');
      await inTransaction(pool,async c=>{await c.query(ddl);});
    }
    assert.deepEqual(await migrate(pool),[]);
    assert.equal(await readPersonalCsv(pool,first),csv);assert.deepEqual(await readPersonalXlsx(pool,first),xlsx);
    const cfg=process.env.EXPENSEER_CI_M4_INVESTMENT_FIXTURE;delete process.env.EXPENSEER_CI_M4_INVESTMENT_FIXTURE;
    try{assert.throws(()=>manualInvestmentFixture(pool),/unavailable/);}finally{process.env.EXPENSEER_CI_M4_INVESTMENT_FIXTURE=cfg;}
    const svc=manualInvestmentFixture(pool),debtSvc=manualDebtFixture(pool);
    const request={id:randomUUID(),label:'=Fictional manual holding',acquiredDate:'2026-08-01',historicalCost:'100.03'};
    const a=await svc.create(first,request);
    assert.deepEqual(a,{id:request.id,label:request.label,acquiredDate:request.acquiredDate,historicalCostPaise:'10003'});
    assert.deepEqual(await svc.create(first,request),a);
    await assert.rejects(svc.create(first,{...request,historicalCost:'100.04'}),{code:'idempotency_mismatch'});
    const b=await svc.create(first,{...request,id:randomUUID(),label:'Fictional second holding',historicalCost:'50.01'});
    const old={id:randomUUID(),holdingId:a.id,date:'2026-08-02',recordedValue:'120.02'};
    const results=await Promise.all([svc.recordValue(first,old),svc.recordValue(first,old)]);
    assert.deepEqual(results[0],results[1]);assert.equal(results[0].recordedValuePaise,'12002');
    await assert.rejects(svc.recordValue(first,{...old,recordedValue:'120.03'}),{code:'idempotency_mismatch'});
    await assert.rejects(svc.recordValue(first,{...old,id:randomUUID(),date:'2026-07-31'}),{code:'invalid_input'});
    await assert.rejects(svc.recordValue(second,old),{code:'not_found'});
    await assert.rejects(svc.exportJson({workspaceId:first.workspaceId,userId:second.userId}),{code:'not_found'});
    // Distinct keys competing for one holding/date: one record, one conflict.
    const latest={...old,id:randomUUID(),date:'2026-08-03',recordedValue:'130.05'};
    const race=await Promise.allSettled([svc.recordValue(first,latest),svc.recordValue(first,{...latest,id:randomUUID()})]);
    assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
    const rejected=race.find(r=>r.status==='rejected');assert.ok(rejected?.status==='rejected');assert.equal(rejected.reason.code,'valuation_date_exists');
    const historical=await svc.asOf(first,'2026-08-02');
    assert.equal(historical.totalRecordedValuePaise,null);assert.equal(historical.missingValuationCount,1);
    assert.equal(historical.holdings.find(h=>h.holdingId===a.id)?.latestRecordedValuePaise,'12002');
    const zero=await svc.recordValue(first,{id:randomUUID(),holdingId:b.id,date:'2026-08-04',recordedValue:'0.00'});
    assert.equal(zero.recordedValuePaise,'0');
    const complete=await svc.asOf(first,'2026-08-04');
    assert.equal(complete.totalHistoricalCostPaise,'15004');assert.equal(complete.totalRecordedValuePaise,'13005');
    assert.equal(complete.differenceFromHistoricalCostPaise,'-1999');assert.equal(complete.completeForSuppliedHoldings,true);
    const body=await svc.exportJson(first),doc=JSON.parse(body);
    assert.equal(body,await svc.exportJson(first));assert.equal(doc.format,'manual-investment-fixture-v1');
    assert.equal(doc.fixtureOnly,true);assert.equal(doc.holdings.length,2);assert.equal(doc.valuations.length,3);
    assert.deepEqual(doc.latestRecordedSnapshot,complete);assert.ok(!body.includes(first.userId)&&!body.includes(first.workspaceId));
    assert.equal(JSON.parse(await svc.exportJson(empty)).latestRecordedSnapshot,null);
    await assert.rejects(svc.create(first,{...request,id:randomUUID(),historicalCost:'90000000000000.00'}),{code:'investment_fixture_unavailable'});
    await assert.rejects(svc.recordValue(first,{id:randomUUID(),holdingId:b.id,date:'2026-08-05',recordedValue:'90000000000000.00'}),{code:'investment_fixture_unavailable'});
    assert.equal(await svc.exportJson(first),body);
    await assert.rejects(readPersonalCsv(pool,first),{code:'investment_export_required'});
    await assert.rejects(readPersonalXlsx(pool,first),{code:'investment_export_required'});
    assert.equal(await readPersonalCsv(pool,empty),emptyCsv);assert.deepEqual(await readPersonalXlsx(pool,empty),emptyXlsx);
    assert.deepEqual(await dashboard(pool,first.workspaceId,'2026-08'),baseline);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.ledger_entries WHERE workspace_id=$1',[first.workspaceId])).rows[0].count,0);
    // The debt and investment standalone fixtures share one lock and cannot coexist in a workspace.
    const debt={id:randomUUID(),label:'Fictional debt',openingDate:'2026-08-01',openingPrincipal:'10.00'};
    await assert.rejects(debtSvc.create(first,debt),{code:'investment_export_required'});
    await assert.rejects(debtSvc.exportJson(first),{code:'investment_export_required'});
    await debtSvc.create(second,debt);await assert.rejects(svc.create(second,request),{code:'debt_export_required'});
    await assert.rejects(svc.exportJson(second),{code:'debt_export_required'});
    const mixed=await Promise.allSettled([debtSvc.create(raceOwner,debt),svc.create(raceOwner,request)]);
    assert.equal(mixed.filter(r=>r.status==='fulfilled').length,1);
    assert.equal(mixed.filter(r=>r.status==='rejected').length,1);
    const blocked=mixed.find(r=>r.status==='rejected');assert.ok(blocked?.status==='rejected');
    assert.ok(['debt_export_required','investment_export_required'].includes(blocked.reason.code));
    const cross=await pool.query(`SELECT (SELECT count(*) FROM expenseer_debt_fixture.debts WHERE workspace_id=$1)::int AS debts,
      (SELECT count(*) FROM expenseer_investment_fixture.holdings WHERE workspace_id=$1)::int AS holdings`,[raceOwner.workspaceId]);
    assert.equal(cross.rows[0].debts+cross.rows[0].holdings,1);
    // Prior FX variants keep their versioned export semantics, but refuse omission of either standalone fixture.
    for(const rel of ['013_foreign_currency_accounts.up.sql','014_foreign_currency_transfers.up.sql']){
      const ddl=await readFile(new URL('../server/m4/release/'+rel,import.meta.url),'utf8');
      await inTransaction(pool,async c=>{await c.query(ddl);});
    }
    for(const s of [first,second,fxOwner,empty]){
      await pool.query("INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v2')",[s.workspaceId,s.userId]);
      await pool.query("INSERT INTO public.foreign_currency_transfer_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v3')",[s.workspaceId,s.userId]);
    }
    const v2={enabled:true,exportContract:'personal-currency-v2'},v3={enabled:true,exportContract:'personal-currency-v3'};
    await assert.rejects(readPersonalCurrencyJson(pool,first,v2),{code:'investment_export_required'});
    await assert.rejects(foreignCurrencyTransferRecords(pool,v3).exportJson(first),{code:'investment_export_required'});
    await assert.rejects(readPersonalCurrencyJson(pool,second,v2),{code:'debt_export_required'});
    await assert.rejects(foreignCurrencyTransferRecords(pool,v3).exportJson(second),{code:'debt_export_required'});
    assert.equal(JSON.parse(await readPersonalCurrencyJson(pool,empty,v2)).format,'personal-currency-v2');
    assert.equal(JSON.parse(await foreignCurrencyTransferRecords(pool,v3).exportJson(empty)).format,'personal-currency-v3');
    const fx=foreignCurrencyAccounts(pool,v2),opening={id:randomUUID(),name:'Fictional currency account',kind:'cash',currencyCode:'USD',openingAmount:'1.00'};
    await assert.rejects(fx.create(first,opening),{code:'investment_export_required'});
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.foreign_currency_accounts WHERE workspace_id=$1',[first.workspaceId])).rows[0].count,0);
    await fx.create(fxOwner,opening);
    await assert.rejects(svc.create(fxOwner,request),{code:'currency_export_required'});
    await assert.rejects(debtSvc.create(fxOwner,debt),{code:'currency_export_required'});
    await assert.rejects(svc.exportJson(fxOwner),{code:'currency_export_required'});
    const direct=`INSERT INTO expenseer_investment_fixture.valuations(workspace_id,owner_user_id,holding_id,id,valuation_date,recorded_value_paise)
      VALUES($1,$2,$3,$4,'2026-08-06',1)`;
    await assert.rejects(pool.query(direct,[second.workspaceId,second.userId,a.id,randomUUID()]),{code:'23503'});
    await assert.rejects(pool.query('UPDATE expenseer_investment_fixture.holdings SET label=$1 WHERE id=$2',['Fictional change',a.id]),{code:'23514'});
    await assert.rejects(pool.query('DELETE FROM expenseer_investment_fixture.valuations WHERE id=$1',[old.id]),{code:'23514'});
    await assert.rejects(pool.query('TRUNCATE expenseer_investment_fixture.valuations'),{code:'23514'});
    assert.equal(await svc.exportJson(first),body);
    // Direct privileged corruption cannot produce a plausible partial artifact.
    await pool.query(`INSERT INTO expenseer_debt_fixture.debts(workspace_id,owner_user_id,id,label,opening_date,opening_principal_paise)
      VALUES($1,$2,$3,'Fictional bypass','2026-08-01',1)`,[first.workspaceId,first.userId,randomUUID()]);
    await assert.rejects(svc.exportJson(first),{code:'debt_export_required'});
    await assert.rejects(debtSvc.exportJson(first),{code:'investment_export_required'});
    await assert.rejects(readPersonalCsv(pool,first),{code:'debt_export_required'});
    assert.deepEqual(await dashboard(pool,first.workspaceId,'2026-08'),baseline);
  }finally{await pool.end();}
});
