import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { register, consumeToken } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { dashboard } from '../server/ledger.ts';
import { readPersonalCsv } from '../server/m2/personal-export.ts';
import { readPersonalXlsx } from '../server/m3/personal-xlsx.ts';
import { readPersonalCurrencyJson } from '../server/m4/personal-currency-export.ts';
import { foreignCurrencyTransferRecords } from '../server/m4/foreign-currency-transfers.ts';
import { manualDebtFixture } from '../server/m4/manual-debt-fixture.ts';
import { migrate } from '../server/migrate.ts';
import type { Scope } from '../server/model.ts';
import { createAccount } from '../server/model.ts';

test('manual debt fixture persistence, replay, scoped export and no ledger posting',async()=>{
  assert.equal(process.env.CI,'true');
  assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m4-manual-debt-storage-qualification');
  assert.equal(process.env.GITHUB_REF_TYPE,'branch');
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
      const email='m4-debt-fixture-'+randomUUID()+'@example.test';
      const issued=await register(pool,{email,password:randomUUID(),name:'Fictional debt owner'},true);
      assert.ok(issued.localToken);await consumeToken(pool,'verify',issued.localToken);
      const result=await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId",m.user_id AS "userId" FROM public.memberships m
        JOIN public.users u ON m.user_id=u.id WHERE u.email=$1 AND u.verified_at IS NOT NULL AND m.role='owner'`,[email]);
      assert.equal(result.rows.length,1);return result.rows[0];
    }
    const first=await owner(),second=await owner();
    await inTransaction(pool,client=>createAccount(client,first.workspaceId,{name:'Fictional INR cash',kind:'cash',opening:'75.00'}));
    const baseline=await dashboard(pool,first.workspaceId,'2026-08'),csv=await readPersonalCsv(pool,first),xlsx=await readPersonalXlsx(pool,first);
    const otherCsv=await readPersonalCsv(pool,second),otherXlsx=await readPersonalXlsx(pool,second);
    assert.equal(baseline.netBalancePaise,'7500');
    assert.equal((await pool.query("SELECT to_regnamespace('expenseer_debt_fixture') AS fixture")).rows[0].fixture,null);
    const ddl=await readFile(new URL('../server/m4/manual-debt-fixture.sql',import.meta.url),'utf8');
    await inTransaction(pool,async c=>{await c.query(ddl);});assert.deepEqual(await migrate(pool),[]);
    assert.equal(await readPersonalCsv(pool,first),csv);assert.deepEqual(await readPersonalXlsx(pool,first),xlsx);
    const cfg=process.env.EXPENSEER_CI_M4_DEBT_FIXTURE;delete process.env.EXPENSEER_CI_M4_DEBT_FIXTURE;
    try{assert.throws(()=>manualDebtFixture(pool),/unavailable/);}finally{process.env.EXPENSEER_CI_M4_DEBT_FIXTURE=cfg;}
    const service=manualDebtFixture(pool);
    const opening={id:randomUUID(),label:'=Fictional manual principal',openingDate:'2026-08-01',openingPrincipal:'100.03'};
    const debt=await service.create(first,opening);
    assert.deepEqual(debt,{id:opening.id,label:opening.label,openingDate:opening.openingDate,openingPrincipalPaise:'10003'});
    assert.deepEqual(await service.create(first,opening),debt);
    await assert.rejects(service.create(first,{...opening,openingPrincipal:'100.04'}),{code:'idempotency_mismatch'});
    const record={id:randomUUID(),debtId:debt.id,date:'2026-08-02',principal:'25.01',interestAndFees:'1.02'};
    const replay=await Promise.all([service.repay(first,record),service.repay(first,record)]);
    assert.deepEqual(replay[0],replay[1]);
    assert.deepEqual(replay[0],{id:record.id,debtId:debt.id,date:record.date,principalPaise:'2501',interestAndFeesPaise:'102'});
    await assert.rejects(service.repay(first,{...record,principal:'25.02'}),{code:'idempotency_mismatch'});
    await assert.rejects(service.repay(second,record),{code:'not_found'});
    await assert.rejects(service.exportJson({workspaceId:first.workspaceId,userId:second.userId}),{code:'not_found'});
    const attempt={...record,id:randomUUID(),principal:'50.00',interestAndFees:'0'};
    const race=await Promise.allSettled([service.repay(first,attempt),service.repay(first,{...attempt,id:randomUUID()})]);
    assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
    const rejected=race.find(r=>r.status==='rejected');
    assert.ok(rejected?.status==='rejected');assert.equal(rejected.reason.code,'debt_fixture_unavailable');
    await assert.rejects(service.repay(first,{...record,id:randomUUID(),date:'2026-07-31',principal:'1'}),{code:'debt_fixture_unavailable'});
    const body=await service.exportJson(first),document=JSON.parse(body);
    assert.equal(body,await service.exportJson(first));assert.equal(document.format,'manual-debt-fixture-v1');
    assert.deepEqual(document.debts,[debt]);assert.equal(document.repayments.length,2);
    assert.deepEqual(document.projections,[{currency:'INR',debtId:debt.id,asOf:'2026-08-02',
      openingPrincipalPaise:'10003',principalPaidPaise:'7501',interestAndFeesPaidPaise:'102',
      totalRecordedPaidPaise:'7603',remainingPrincipalPaise:'2502',principalSettled:false,repaymentCount:2}]);
    assert.equal(JSON.parse(await service.exportJson(second)).debts.length,0);
    assert.equal(await readPersonalCsv(pool,second),otherCsv);assert.deepEqual(await readPersonalXlsx(pool,second),otherXlsx);
    await assert.rejects(readPersonalCsv(pool,first),{code:'debt_export_required'});
    await assert.rejects(readPersonalXlsx(pool,first),{code:'debt_export_required'});
    assert.deepEqual(await dashboard(pool,first.workspaceId,'2026-08'),baseline);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.ledger_entries WHERE workspace_id=$1',[first.workspaceId])).rows[0].count,0);
    // The prospective currency formats are also complete-file claims: no debt omission.
    for(const rel of ['013_foreign_currency_accounts.up.sql','014_foreign_currency_transfers.up.sql']){
      const ddl=await readFile(new URL('../server/m4/release/'+rel,import.meta.url),'utf8');
      await inTransaction(pool,async c=>{await c.query(ddl);});
    }
    for(const s of [first,second]){
      await pool.query("INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v2')",[s.workspaceId,s.userId]);
      await pool.query("INSERT INTO public.foreign_currency_transfer_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v3')",[s.workspaceId,s.userId]);
    }
    const v2={enabled:true,exportContract:'personal-currency-v2'},v3={enabled:true,exportContract:'personal-currency-v3'};
    await assert.rejects(readPersonalCurrencyJson(pool,first,v2),{code:'debt_export_required'});
    await assert.rejects(foreignCurrencyTransferRecords(pool,v3).exportJson(first),{code:'debt_export_required'});
    assert.equal(JSON.parse(await readPersonalCurrencyJson(pool,second,v2)).format,'personal-currency-v2');
    assert.equal(JSON.parse(await foreignCurrencyTransferRecords(pool,v3).exportJson(second)).format,'personal-currency-v3');
    // Direct FK and immutable row checks do not depend on service-level filters.
    await assert.rejects(pool.query(`INSERT INTO expenseer_debt_fixture.repayments(workspace_id,owner_user_id,debt_id,id,repayment_date,principal_paise,cost_paise)
      VALUES($1,$2,$3,$4,'2026-08-02',1,0)`,[second.workspaceId,second.userId,debt.id,randomUUID()]),{code:'23503'});
    await assert.rejects(pool.query('UPDATE expenseer_debt_fixture.debts SET label=$1 WHERE id=$2',['Fictional alteration',debt.id]),{code:'23514'});
    await assert.rejects(pool.query('DELETE FROM expenseer_debt_fixture.repayments WHERE id=$1',[record.id]),{code:'23514'});
    await assert.rejects(pool.query('TRUNCATE expenseer_debt_fixture.repayments'),{code:'23514'});
    assert.equal(await service.exportJson(first),body);
    // Even a synthetic owner role bypass inserting a structurally valid but overpaid row cannot yield a plausible partial export.
    await pool.query(`INSERT INTO expenseer_debt_fixture.repayments(workspace_id,owner_user_id,debt_id,id,repayment_date,principal_paise,cost_paise)
      VALUES($1,$2,$3,$4,'2026-08-03',2503,0)`,[first.workspaceId,first.userId,debt.id,randomUUID()]);
    await assert.rejects(service.exportJson(first),{code:'debt_fixture_unavailable'});
    assert.deepEqual(await dashboard(pool,first.workspaceId,'2026-08'),baseline);
  }finally{await pool.end();}
});
