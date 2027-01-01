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
import { manualCardFixture } from '../server/m4/manual-card-fixture.ts';
import { manualInvestmentFixture } from '../server/m4/manual-investment-fixture.ts';
import { migrate } from '../server/migrate.ts';
import { createAccount } from '../server/model.ts';
import type { Scope } from '../server/model.ts';

test('manual card fixture persistence, exact replay, export and mutually exclusive financial domains',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m4-manual-card-statement-storage-qualification');
  assert.equal(process.env.GITHUB_REF_TYPE,'branch');assert.equal(process.env.EXPENSEER_CI_M4_INVESTMENT_FIXTURE,'1');
  assert.equal(process.env.EXPENSEER_CI_M4_DEBT_FIXTURE,'1');assert.equal(process.env.EXPENSEER_CI_M4_CARD_FIXTURE,'1');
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
      const email='m4-card-fixture-'+randomUUID()+'@example.test';
      const issued=await register(pool,{email,password:randomUUID(),name:'Fictional card owner'},true);
      assert.ok(issued.localToken);await consumeToken(pool,'verify',issued.localToken);
      const {rows}=await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId",m.user_id AS "userId" FROM public.memberships m
        JOIN public.users u ON u.id=m.user_id WHERE u.email=$1 AND u.verified_at IS NOT NULL AND m.role='owner'`,[email]);
      assert.equal(rows.length,1);return rows[0];
    }
    const first=await owner(),second=await owner(),raceOwner=await owner(),fxOwner=await owner(),empty=await owner(),debtOwner=await owner(),investmentOwner=await owner();
    const card=await inTransaction(pool,c=>createAccount(c,first.workspaceId,{name:'Fictional INR card',kind:'credit_card',opening:'-75.00'}));
    const cash=await inTransaction(pool,c=>createAccount(c,first.workspaceId,{name:'Fictional INR cash',kind:'cash',opening:'100.00'}));
    const card2=await inTransaction(pool,c=>createAccount(c,second.workspaceId,{name:'Fictional second card',kind:'credit_card',opening:'0'}));
    const makeCard=(s:Scope)=>inTransaction(pool,c=>createAccount(c,s.workspaceId,{name:'Fictional card',kind:'credit_card',opening:'0'}));
    const raceCard=await makeCard(raceOwner),fxCard=await makeCard(fxOwner),debtCard=await makeCard(debtOwner),investmentCard=await makeCard(investmentOwner);
    const baseline=await dashboard(pool,first.workspaceId,'2026-08'),csv=await readPersonalCsv(pool,first),xlsx=await readPersonalXlsx(pool,first);
    const emptyCsv=await readPersonalCsv(pool,empty),emptyXlsx=await readPersonalXlsx(pool,empty);
    for(const rel of ['manual-debt-fixture.sql','manual-investment-fixture.sql','manual-card-fixture.sql']){
      const ddl=await readFile(new URL('../server/m4/'+rel,import.meta.url),'utf8');
      await inTransaction(pool,async c=>{await c.query(ddl);});
    }
    assert.equal(await readPersonalCsv(pool,first),csv);assert.deepEqual(await readPersonalXlsx(pool,first),xlsx);
    const cfg=process.env.EXPENSEER_CI_M4_CARD_FIXTURE;delete process.env.EXPENSEER_CI_M4_CARD_FIXTURE;
    try{assert.throws(()=>manualCardFixture(pool),/unavailable/);}finally{process.env.EXPENSEER_CI_M4_CARD_FIXTURE=cfg;}
    const svc=manualCardFixture(pool),debtSvc=manualDebtFixture(pool),investmentSvc=manualInvestmentFixture(pool);
    const request={id:randomUUID(),accountId:card.id,periodStart:'2026-07-01',periodEnd:'2026-07-31',dueDate:'2026-08-10',
      billedAmount:'100.03',billedPrincipal:'90.02',minimumDueAtIssue:'10.01'};
    await assert.rejects(svc.create(first,{...request,accountId:cash.id}),{code:'not_found'});
    await assert.rejects(svc.create(first,{...request,accountId:card2.id}),{code:'not_found'});
    await assert.rejects(svc.create(second,request),{code:'not_found'});
    const [a,replay]=await Promise.all([svc.create(first,request),svc.create(first,request)]);
    assert.deepEqual(a,replay);
    assert.deepEqual(a,{id:request.id,accountId:card.id,periodStart:request.periodStart,periodEnd:request.periodEnd,dueDate:request.dueDate,
      billedAmountPaise:'10003',billedPrincipalPaise:'9002',minimumDueAtIssuePaise:'1001'});
    await assert.rejects(svc.create(first,{...request,billedAmount:'100.04'}),{code:'idempotency_mismatch'});
    const bRequest={...request,id:randomUUID(),periodStart:'2026-08-01',periodEnd:'2026-08-31',dueDate:'2026-09-10',billedPrincipal:null,minimumDueAtIssue:null};
    const newRace=await Promise.allSettled([svc.create(first,bRequest),svc.create(first,{...bRequest,id:randomUUID()})]);
    assert.equal(newRace.filter(r=>r.status==='fulfilled').length,1);
    const overlap=newRace.find(r=>r.status==='rejected');assert.ok(overlap?.status==='rejected');assert.equal(overlap.reason.code,'card_statement_overlap');
    const c={id:randomUUID(),accountId:card.id,statementId:a.id,creditedDate:'2026-08-01',amountCredited:'40.01'};
    const same=await Promise.all([svc.recordCredit(first,c),svc.recordCredit(first,c)]);
    assert.deepEqual(same[0],same[1]);assert.equal(same[0].amountCreditedPaise,'4001');
    await assert.rejects(svc.recordCredit(first,{...c,amountCredited:'40.02'}),{code:'idempotency_mismatch'});
    await assert.rejects(svc.recordCredit(first,{...c,id:randomUUID(),creditedDate:'2026-07-30'}),{code:'invalid_input'});
    await assert.rejects(svc.recordCredit(second,c),{code:'not_found'});
    await assert.rejects(svc.exportJson({workspaceId:first.workspaceId,userId:second.userId}),{code:'not_found'});
    const last={...c,id:randomUUID(),amountCredited:'60.02'};
    const creditRace=await Promise.allSettled([svc.recordCredit(first,last),svc.recordCredit(first,{...last,id:randomUUID()})]);
    assert.equal(creditRace.filter(r=>r.status==='fulfilled').length,1);
    const over=creditRace.find(r=>r.status==='rejected');assert.ok(over?.status==='rejected');assert.equal(over.reason.code,'card_credit_exceeds_billed');
    const body=await svc.exportJson(first),doc=JSON.parse(body);
    assert.equal(body,await manualCardFixture(pool).exportJson(first));assert.equal(doc.format,'manual-card-statement-fixture-v1');assert.equal(doc.fixtureOnly,true);
    assert.equal(doc.completePersonalExport,false);assert.equal(doc.statements.length,2);assert.equal(doc.credits.length,2);assert.equal(doc.projections.length,1);
    const projected=doc.projections[0];assert.equal(projected.actualCardBalanceAvailable,false);assert.equal(projected.aggregateAcrossStatementsAvailable,false);
    assert.equal(projected.statements[0].remainingRecordedStatementPaise,'0');assert.equal(projected.statements[0].minimumDueAtIssuePaise,'1001');
    assert.equal(projected.statements[1].remainingRecordedStatementPaise,'10003');assert.equal(projected.statements[1].minimumDueAtIssuePaise,null);
    assert.ok(!body.includes(first.userId)&&!body.includes(first.workspaceId));
    assert.deepEqual(JSON.parse(await svc.exportJson(empty)).statements,[]);
    await assert.rejects(readPersonalCsv(pool,first),{code:'card_export_required'});
    await assert.rejects(readPersonalXlsx(pool,first),{code:'card_export_required'});
    assert.equal(await readPersonalCsv(pool,empty),emptyCsv);assert.deepEqual(await readPersonalXlsx(pool,empty),emptyXlsx);
    assert.deepEqual(await dashboard(pool,first.workspaceId,'2026-08'),baseline);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.ledger_entries WHERE workspace_id=$1',[first.workspaceId])).rows[0].count,0);
    // Cross-domain admission and read export share the workspace mutation lock.
    const debt={id:randomUUID(),label:'Fictional debt',openingDate:'2026-08-01',openingPrincipal:'10.00'};
    const investment={id:randomUUID(),label:'Fictional holding',acquiredDate:'2026-08-01',historicalCost:'10.00'};
    await assert.rejects(debtSvc.create(first,debt),{code:'card_export_required'});
    await assert.rejects(investmentSvc.create(first,investment),{code:'card_export_required'});
    await assert.rejects(debtSvc.exportJson(first),{code:'card_export_required'});
    await assert.rejects(investmentSvc.exportJson(first),{code:'card_export_required'});
    await debtSvc.create(debtOwner,debt);await assert.rejects(svc.create(debtOwner,{...request,accountId:debtCard.id}),{code:'debt_export_required'});
    await investmentSvc.create(investmentOwner,investment);await assert.rejects(svc.create(investmentOwner,{...request,accountId:investmentCard.id}),{code:'investment_export_required'});
    const mixed=await Promise.allSettled([debtSvc.create(raceOwner,debt),investmentSvc.create(raceOwner,investment),svc.create(raceOwner,{...request,accountId:raceCard.id})]);
    assert.equal(mixed.filter(r=>r.status==='fulfilled').length,1);
    for(const reject of mixed.filter(r=>r.status==='rejected'))assert.ok(['debt_export_required','investment_export_required','card_export_required'].includes(reject.reason.code));
    for(const rel of ['013_foreign_currency_accounts.up.sql','014_foreign_currency_transfers.up.sql']){
      const ddl=await readFile(new URL('../server/m4/release/'+rel,import.meta.url),'utf8');await inTransaction(pool,async c=>{await c.query(ddl);});
    }
    for(const s of [first,fxOwner,empty]){
      await pool.query("INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v2')",[s.workspaceId,s.userId]);
      await pool.query("INSERT INTO public.foreign_currency_transfer_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v3')",[s.workspaceId,s.userId]);
    }
    const v2={enabled:true,exportContract:'personal-currency-v2'},v3={enabled:true,exportContract:'personal-currency-v3'};
    await assert.rejects(readPersonalCurrencyJson(pool,first,v2),{code:'card_export_required'});
    await assert.rejects(foreignCurrencyTransferRecords(pool,v3).exportJson(first),{code:'card_export_required'});
    assert.equal(JSON.parse(await readPersonalCurrencyJson(pool,empty,v2)).format,'personal-currency-v2');
    assert.equal(JSON.parse(await foreignCurrencyTransferRecords(pool,v3).exportJson(empty)).format,'personal-currency-v3');
    const fx=foreignCurrencyAccounts(pool,v2),opening={id:randomUUID(),name:'Fictional currency account',kind:'cash',currencyCode:'USD',openingAmount:'1.00'};
    await assert.rejects(fx.create(first,opening),{code:'card_export_required'});
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.foreign_currency_accounts WHERE workspace_id=$1',[first.workspaceId])).rows[0].count,0);
    await fx.create(fxOwner,opening);await assert.rejects(svc.create(fxOwner,{...request,accountId:fxCard.id}),{code:'currency_export_required'});
    await assert.rejects(svc.exportJson(fxOwner),{code:'currency_export_required'});
    await assert.rejects(pool.query('UPDATE public.accounts SET kind=$1 WHERE workspace_id=$2 AND id=$3',['cash',first.workspaceId,card.id]),{code:'23503'});
    await assert.rejects(pool.query(`INSERT INTO expenseer_card_fixture.credits(workspace_id,owner_user_id,account_id,statement_id,id,credited_date,credited_paise)
      VALUES($1,$2,$3,$4,$5,'2026-08-02',1)`,[second.workspaceId,second.userId,card2.id,a.id,randomUUID()]),{code:'23503'});
    await assert.rejects(pool.query('UPDATE expenseer_card_fixture.statements SET billed_paise=1 WHERE id=$1',[a.id]),{code:'23514'});
    await assert.rejects(pool.query('DELETE FROM expenseer_card_fixture.credits WHERE id=$1',[c.id]),{code:'23514'});
    await assert.rejects(pool.query('TRUNCATE expenseer_card_fixture.credits'),{code:'23514'});
    assert.equal(await svc.exportJson(first),body);
    // Privileged invalid direct credit cannot become a plausible partial artifact.
    await pool.query(`INSERT INTO expenseer_card_fixture.credits(workspace_id,owner_user_id,account_id,statement_id,id,credited_date,credited_paise)
      VALUES($1,$2,$3,$4,$5,'2026-08-02',1)`,[first.workspaceId,first.userId,card.id,a.id,randomUUID()]);
    await assert.rejects(svc.exportJson(first),{code:'card_fixture_unavailable'});
    await assert.rejects(readPersonalCsv(pool,first),{code:'card_export_required'});
    assert.deepEqual(await dashboard(pool,first.workspaceId,'2026-08'),baseline);
  }finally{await pool.end();}
});
