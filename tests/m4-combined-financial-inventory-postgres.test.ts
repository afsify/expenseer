import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { register,consumeToken } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database,inTransaction } from '../server/db.ts';
import { migrate } from '../server/migrate.ts';
import { createAccount,categories } from '../server/model.ts';
import type { Scope } from '../server/model.ts';
import { expenseCategorySplitService } from '../server/m3/expense-category-split-service.ts';
import { setReportingExclusion,readReportingExclusion } from '../server/m2/reporting-exclusions.ts';
import { createTransaction,updateTransaction,voidTransaction } from '../server/ledger.ts';
import { readPersonalCsv } from '../server/m2/personal-export.ts';
import { readPersonalXlsx } from '../server/m3/personal-xlsx.ts';
import { readPersonalCurrencyJson } from '../server/m4/personal-currency-export.ts';
import { foreignCurrencyAccounts } from '../server/m4/foreign-currency-accounts.ts';
import { foreignCurrencyTransferRecords } from '../server/m4/foreign-currency-transfers.ts';
import { requireLegacyCurrencyExport } from '../server/m4/currency-export-guard.ts';
import { readCombinedCandidate,readCombinedCandidateInSnapshot,probeCombinedInventoryInSnapshot } from '../server/m4/combined-financial-inventory-fixture.ts';
import type { PoolClient } from 'pg';

test('combined financial inventory uses one independent disposable read-only workspace snapshot',async()=>{
  assert.equal(process.env.CI,'true');assert.equal(process.env.GITHUB_ACTIONS,'true');assert.equal(process.env.GITHUB_REF_TYPE,'branch');
  assert.equal(process.env.GITHUB_REF,'refs/heads/m4-combined-financial-v4-critical-integrity-qualification');
  assert.equal(process.env.EXPENSEER_CI_M4_COMBINED_INVENTORY,'1');
  const url=localDatabaseUrl(process.env.TEST_DATABASE_URL,'expenseer_test'),target=new URL(url);
  assert.equal(target.hostname,'127.0.0.1');assert.equal(target.port,'55432');assert.equal(target.username,'expenseer_test');assert.match(target.password,/^[A-F0-9]{48}$/);
  const pool=database(url);
  try{
    const identity=await pool.query(`SELECT current_database() AS database,current_user AS role,host(inet_server_addr()) AS host,
      inet_server_port() AS port,has_database_privilege(current_user,'expenseer_dev','CONNECT') AS dev_connect`);
    assert.deepEqual(identity.rows,[{database:'expenseer_test',role:'expenseer_test',host:'127.0.0.1',port:55432,dev_connect:false}]);
    assert.equal((await migrate(pool)).length,12);
    async function owner():Promise<Scope>{
      const email='m4-combined-inventory-'+randomUUID()+'@example.test';
      const issued=await register(pool,{email,password:randomUUID(),name:'Fictional inventory owner'},true);
      assert.ok(issued.localToken);await consumeToken(pool,'verify',issued.localToken);
      const {rows}=await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId",m.user_id AS "userId" FROM public.memberships m JOIN public.users u ON u.id=m.user_id
        WHERE u.email=$1 AND u.verified_at IS NOT NULL AND m.role='owner'`,[email]);
      assert.equal(rows.length,1);return rows[0];
    }
    const ledgerOwner=await owner(),debtOwner=await owner(),investmentOwner=await owner(),cardOwner=await owner(),fxOwner=await owner(),empty=await owner(),denied=await owner();
    const beforeSchemas=await readPersonalCsv(pool,empty);
    await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    for(const rel of ['manual-debt-fixture.sql','manual-investment-fixture.sql','manual-card-fixture.sql','release/013_foreign_currency_accounts.up.sql','release/014_foreign_currency_transfers.up.sql']){
      const ddl=await readFile(new URL('../server/m4/'+rel,import.meta.url),'utf8');await inTransaction(pool,async c=>{await c.query(ddl);});
      if(rel!=='release/014_foreign_currency_transfers.up.sql')await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    }
    assert.equal(await readPersonalCsv(pool,empty),beforeSchemas);
    // Unknown schema/data structures, including sensitive platform additions,
    // must fail closed without reading their row data. The reader remains in
    // the same repeatable snapshot and recognizes every declared data relation.
    assert.equal(JSON.parse(await readCombinedCandidate(pool,empty)).releaseReady,false);
    await inTransaction(pool,async client=>{
      const before=await probeCombinedInventoryInSnapshot(client,empty);
      await pool.query('CREATE TABLE public.synthetic_unknown_inventory (id integer)');
      const pinned=JSON.parse(await readCombinedCandidateInSnapshot(client,empty));assert.deepEqual(pinned.inventory,before);
    },true);
    await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    await pool.query('DROP TABLE public.synthetic_unknown_inventory');
    await pool.query('CREATE SCHEMA synthetic_unknown_schema');
    await pool.query('CREATE VIEW synthetic_unknown_schema.synthetic_unknown_view AS SELECT 1 AS fixture');
    await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    await pool.query('DROP VIEW synthetic_unknown_schema.synthetic_unknown_view');await pool.query('DROP SCHEMA synthetic_unknown_schema');
    await pool.query('ALTER TABLE public.sessions RENAME TO synthetic_missing_session_relation');
    await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    await pool.query('ALTER TABLE public.synthetic_missing_session_relation RENAME TO sessions');
    await pool.query('ALTER TABLE public.sessions ADD COLUMN synthetic_unknown_column text');
    await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    await pool.query('ALTER TABLE public.sessions DROP COLUMN synthetic_unknown_column');
    await pool.query('ALTER TABLE public.sessions RENAME COLUMN csrf_token TO synthetic_missing_column');
    await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    await pool.query('ALTER TABLE public.sessions RENAME COLUMN synthetic_missing_column TO csrf_token');
    // A known column whose type changed also fails; name-only catalogue checks
    // would miss this. No data read from private session rows.
    await pool.query('ALTER TABLE public.sessions ALTER COLUMN csrf_token TYPE text');
    await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    await pool.query('ALTER TABLE public.sessions ALTER COLUMN csrf_token TYPE char(64)');
    // A required projected-column permission is a gate. Private credential
    // or session columns are not required and never read by this reader.
    await pool.query('REVOKE SELECT ON public.labels FROM expenseer_test');
    try{await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});}
    finally{await pool.query('GRANT SELECT ON public.labels TO expenseer_test');}
    await pool.query('REVOKE SELECT ON public.sessions,public.local_auth_tokens,public.idempotency_keys FROM expenseer_test');
    try{
      const allowed=JSON.parse(await readCombinedCandidate(pool,empty));assert.equal(allowed.completePersonalExport,false);
      for(const key of ['sessions','local_auth_tokens','idempotency_keys','password_hash','csrf_token','token_hash','request_hash'])assert.ok(!JSON.stringify(allowed).includes(key));
    }finally{await pool.query('GRANT SELECT ON public.sessions,public.local_auth_tokens,public.idempotency_keys TO expenseer_test');}
    // Disposable metadata-only mutations of critical scaffolding. No production
    // grant/schema change, and no attempt to treat a restored CHECK as equivalent.
    const checkName=(await pool.query<{name:string}>(`SELECT pg_catalog.quote_ident(conname) AS name FROM pg_catalog.pg_constraint
      WHERE conrelid='public.expense_category_splits'::regclass AND contype='c'
        AND conkey=ARRAY[(SELECT attnum FROM pg_catalog.pg_attribute WHERE attrelid=conrelid AND attname='amount_paise')]::smallint[]`)).rows;
    assert.equal(checkName.length,1);
    await pool.query('ALTER TABLE public.expense_category_splits DROP CONSTRAINT '+checkName[0].name);
    await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    await pool.query('ALTER TABLE public.expense_category_splits ADD CONSTRAINT '+checkName[0].name+' CHECK(amount_paise BETWEEN 1 AND 9000000000000000) NOT VALID');
    await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    await pool.query('ALTER TABLE public.expense_category_splits VALIDATE CONSTRAINT '+checkName[0].name);
    const fkName=(await pool.query<{name:string}>(`SELECT pg_catalog.quote_ident(conname) AS name FROM pg_catalog.pg_constraint
      WHERE conrelid='public.expense_category_allocations'::regclass AND contype='f' AND confrelid='public.expense_category_splits'::regclass`)).rows;
    assert.equal(fkName.length,1);
    await pool.query('ALTER TABLE public.expense_category_allocations DROP CONSTRAINT '+fkName[0].name);
    await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    await pool.query('ALTER TABLE public.expense_category_allocations ADD CONSTRAINT '+fkName[0].name+' FOREIGN KEY(workspace_id,transaction_id) REFERENCES public.expense_category_splits(workspace_id,transaction_id)');
    await pool.query('ALTER TABLE public.foreign_currency_transfer_records DISABLE TRIGGER reject_foreign_currency_transfer_update_delete');
    await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    await pool.query('ALTER TABLE public.foreign_currency_transfer_records ENABLE TRIGGER reject_foreign_currency_transfer_update_delete');
    await pool.query('ALTER TABLE public.expense_category_allocations DISABLE TRIGGER expense_category_split_total_allocations');
    await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    await pool.query('ALTER TABLE public.expense_category_allocations ENABLE TRIGGER expense_category_split_total_allocations');
    await pool.query('ALTER TABLE expenseer_debt_fixture.debts DISABLE TRIGGER debt_immutable');
    await assert.rejects(readCombinedCandidate(pool,empty),{code:'combined_candidate_unavailable'});
    await pool.query('ALTER TABLE expenseer_debt_fixture.debts ENABLE TRIGGER debt_immutable');
    assert.equal(JSON.parse(await readCombinedCandidate(pool,empty)).releaseReady,false);
    const cfg=process.env.EXPENSEER_CI_M4_COMBINED_INVENTORY;delete process.env.EXPENSEER_CI_M4_COMBINED_INVENTORY;
    try{assert.throws(()=>readCombinedCandidate(pool,empty),/Disposable combined inventory qualification required/);}finally{process.env.EXPENSEER_CI_M4_COMBINED_INVENTORY=cfg;}
    await assert.rejects(inTransaction(pool,c=>readCombinedCandidateInSnapshot(c,empty)),/Disposable read-only repeatable snapshot required/);
    await assert.rejects(readCombinedCandidate(pool,{workspaceId:empty.workspaceId,userId:ledgerOwner.userId}),{code:'not_found'});
    await pool.query('UPDATE public.users SET email=$1 WHERE id=$2',['fixture-denied-'+randomUUID()+'@example.invalid',denied.userId]);
    await assert.rejects(readCombinedCandidate(pool,denied),{code:'not_found'});
    const makeAccount=(s:Scope,name:string,kind:'cash'|'credit_card',opening:string)=>inTransaction(pool,c=>createAccount(c,s.workspaceId,{name,kind,opening}));
    const cash=await makeAccount(ledgerOwner,'Fictional cash','cash','100.00'),card=await makeAccount(ledgerOwner,'Fictional card','credit_card','-50.00');
    const category=(await categories(pool,ledgerOwner.workspaceId)).find(c=>c.kind==='expense')!;
    assert.ok(category);
    const tx=await inTransaction(pool,c=>createTransaction(c,ledgerOwner.workspaceId,{kind:'transfer',accountId:cash.id,destinationId:card.id,amount:'10.01',occurredAt:'2026-08-01T00:00:00.000Z',notes:'Fictional transfer'}));
    const spent=await inTransaction(pool,c=>createTransaction(c,ledgerOwner.workspaceId,{kind:'expense',accountId:card.id,categoryId:category.id,amount:'2.00',occurredAt:'2026-08-02T00:00:00.000Z',notes:'Fictional expense'}));
    assert.ok(tx.id&&spent.id);
    // Historical template versions remain valid evidence even after edits.
    await pool.query('UPDATE public.accounts SET version=2 WHERE workspace_id=$1 AND id=$2',[ledgerOwner.workspaceId,card.id]);
    await pool.query('UPDATE public.categories SET version=2 WHERE workspace_id=$1 AND id=$2',[ledgerOwner.workspaceId,category.id]);
    // Existing services are not enabled for this branch. Only explicit
    // disposable test seeding, one mutually exclusive domain per owner,
    // using the unchanged shared lock and all-domain empty guard before insert.
    async function seedStandalone(s:Scope,write:(c:PoolClient)=>Promise<void>){
      return inTransaction(pool,async c=>{
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:workspace-mutation:v1:' || ($1::uuid)::text,0))",[s.workspaceId]);
        await requireLegacyCurrencyExport(c,s.workspaceId);
        await write(c);
      });
    }
    const debtId=randomUUID();
    await seedStandalone(debtOwner,async c=>{
      await c.query(`INSERT INTO expenseer_debt_fixture.debts(workspace_id,owner_user_id,id,label,opening_date,opening_principal_paise) VALUES($1,$2,$3,'Fictional principal','2026-08-01',10003)`,[debtOwner.workspaceId,debtOwner.userId,debtId]);
      await c.query(`INSERT INTO expenseer_debt_fixture.repayments(workspace_id,owner_user_id,debt_id,id,repayment_date,principal_paise,cost_paise) VALUES($1,$2,$3,$4,'2026-08-02',2001,101)`,[debtOwner.workspaceId,debtOwner.userId,debtId,randomUUID()]);
    });
    await assert.rejects(seedStandalone(debtOwner,async()=>{throw new Error('Should not reach another writer');}),{code:'debt_export_required'});
    const holdingId=randomUUID();
    await seedStandalone(investmentOwner,async c=>{
      await c.query(`INSERT INTO expenseer_investment_fixture.holdings(workspace_id,owner_user_id,id,label,acquired_date,historical_cost_paise) VALUES($1,$2,$3,'Fictional holding','2026-08-01',5001),($1,$2,$4,'Fictional missing valuation','2026-08-01',100)`,[investmentOwner.workspaceId,investmentOwner.userId,holdingId,randomUUID()]);
      await c.query(`INSERT INTO expenseer_investment_fixture.valuations(workspace_id,owner_user_id,holding_id,id,valuation_date,recorded_value_paise) VALUES($1,$2,$3,$4,'2026-08-02',0)`,[investmentOwner.workspaceId,investmentOwner.userId,holdingId,randomUUID()]);
    });
    const statementCard=await makeAccount(cardOwner,'Fictional statement card','credit_card','-75.00'),statementId=randomUUID();
    await seedStandalone(cardOwner,async c=>{
      await c.query(`INSERT INTO expenseer_card_fixture.statements(workspace_id,owner_user_id,account_id,id,period_start,period_end,due_date,billed_paise,billed_principal_paise,minimum_due_paise)
        VALUES($1,$2,$3,$4,'2026-07-01','2026-07-31','2026-08-10',10003,9002,1001)`,[cardOwner.workspaceId,cardOwner.userId,statementCard.id,statementId]);
      await c.query(`INSERT INTO expenseer_card_fixture.credits(workspace_id,owner_user_id,account_id,statement_id,id,credited_date,credited_paise)
        VALUES($1,$2,$3,$4,$5,'2026-08-02',4001)`,[cardOwner.workspaceId,cardOwner.userId,statementCard.id,statementId,randomUUID()]);
    });
    const v2={enabled:true,exportContract:'personal-currency-v2'},v3={enabled:true,exportContract:'personal-currency-v3'};
    for(const s of [fxOwner,debtOwner,investmentOwner,cardOwner]){
      await pool.query("INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v2')",[s.workspaceId,s.userId]);
      await pool.query("INSERT INTO public.foreign_currency_transfer_release_permits(workspace_id,owner_user_id,export_contract) VALUES($1,$2,'personal-currency-v3')",[s.workspaceId,s.userId]);
    }
    const fx=foreignCurrencyAccounts(pool,v2),pairSvc=foreignCurrencyTransferRecords(pool,v3);
    const usd=await fx.create(fxOwner,{id:randomUUID(),name:'Fictional USD',kind:'cash',currencyCode:'USD',openingAmount:'100.00'});
    const jpy=await fx.create(fxOwner,{id:randomUUID(),name:'Fictional JPY',kind:'cash',currencyCode:'JPY',openingAmount:'0'});
    await pairSvc.record(fxOwner,{id:randomUUID(),sourceId:usd.id,targetId:jpy.id,sourceAmount:'1.25',confirmedTargetAmount:'188',rateTargetMajorPerSourceMajor:'150.5',occurredAt:'2026-08-02T00:00:00.000Z'});
    for(const [s,code] of [[debtOwner,'debt_export_required'],[investmentOwner,'investment_export_required'],[cardOwner,'card_export_required']] as const){
      await assert.rejects(readPersonalCsv(pool,s),{code});await assert.rejects(readPersonalXlsx(pool,s),{code});
      await assert.rejects(readPersonalCurrencyJson(pool,s,v2),{code});await assert.rejects(pairSvc.exportJson(s),{code});
      await assert.rejects(fx.create(s,{id:randomUUID(),name:'Fictional denied FX',kind:'cash',currencyCode:'USD',openingAmount:'1.00'}),{code});
    }
    await assert.rejects(readPersonalCsv(pool,fxOwner),{code:'currency_export_required'});
    await assert.rejects(readPersonalCurrencyJson(pool,fxOwner,v2),{code:'currency_v3_export_required'});
    assert.equal(JSON.parse(await pairSvc.exportJson(fxOwner)).format,'personal-currency-v3');
    const docs=await Promise.all([ledgerOwner,debtOwner,investmentOwner,cardOwner,fxOwner,empty].map(async(s,index)=>{
      try{return JSON.parse(await readCombinedCandidate(pool,s));}
      catch(error){
        // Privacy-safe diagnostic: static synthetic slot, phase and explicitly
        // allowlisted categories only. Never emit SQL, messages or actual rows.
        const knownKinds=['Error','TypeError','RangeError','ZodError','HttpError','DatabaseError','AssertionError'];
        const kind=error instanceof Error&&knownKinds.includes(error.name)?error.name:'unknown';
        const rawCode=error instanceof Error&&'code' in error?error.code:undefined;
        const knownCodes=['combined_candidate_unavailable','not_found','42P01','42703','42P02','42P08','42804','42883','42601','22P02','22007','22008','22003','25006','42501','57014','25P02','08006','23503','23514','40001','40P01'];
        const code=typeof rawCode==='string'&&knownCodes.includes(rawCode)?rawCode:'unknown';
        console.error('M4_INVENTORY_DIAGNOSTIC fixture='+index+' phase=read kind='+kind+' code='+code);
        throw error;
      }
    }));
    const [ledger,debt,investment,cardDoc,foreign,emptyDoc]=docs;
    for(const d of docs){assert.equal(d.releaseReady,false);assert.equal(d.completePersonalExport,false);assert.equal(d.completeForDeclaredInputInventory,true);assert.equal(d.actualNetWorthAvailable,false);assert.equal(d.mixedCurrencyTotalAvailable,false);
      for(const key of ['labels','transactionLabels','monthlyBudgets','savingsGoals','plannedPayments','recurringReminders','transactionTemplates','savedHistoryFilters','categoryRules','reportingExclusionEvents','expenseCategorySplits','expenseCategoryAllocations','expenseCategorySplitEvents'])assert.equal(d.inventory[key],0);
    }
    assert.ok(ledger.inrLedger.categories.length>0);assert.ok(ledger.inrLedger.categories.every((c:Record<string,unknown>)=>!Object.hasOwn(c,'createdAt')));
    assert.equal(ledger.inventory.transactions,2);assert.equal(ledger.inrLedger.accounts.find((a:{id:string})=>a.id===cash.id).balanceMinor,'8999');
    assert.equal(ledger.inrLedger.accounts.find((a:{id:string})=>a.id===card.id).balanceMinor,'-4199');
    assert.equal(debt.inventory.debts,1);assert.equal(debt.inventory.repayments,1);assert.equal(debt.manualDebt.projections[0].remainingPrincipalPaise,'8002');
    assert.equal(investment.inventory.holdings,2);assert.equal(investment.inventory.valuations,1);assert.equal(investment.manualInvestment.projection.totalRecordedValuePaise,null);
    assert.equal(cardDoc.inventory.statements,1);assert.equal(cardDoc.inventory.credits,1);assert.equal(cardDoc.manualCard.projections[0].statements[0].remainingRecordedStatementPaise,'6002');
    assert.equal(foreign.inventory.foreignOpeningAccounts,2);assert.equal(foreign.inventory.foreignTransferRecords,1);
    assert.equal(foreign.foreignAccountProjections.find((a:{currencyCode:string})=>a.currencyCode==='JPY').projectedMinor,'188');
    for(const key of ['accounts','transactions','foreignOpeningAccounts','foreignTransferRecords','debts','repayments','holdings','valuations','statements','credits'])assert.equal(emptyDoc.inventory[key],0);
    assert.equal(debt.inventory.foreignOpeningAccounts,0);assert.equal(investment.inventory.debts,0);assert.equal(cardDoc.inventory.holdings,0);assert.equal(foreign.inventory.statements,0);
    assert.ok(!JSON.stringify(docs).includes(ledgerOwner.userId));
    // Independently scoped labels and composite links remain invisible within
    // the snapshot taken before their commit, but appear in a fresh read.
    const labelId=randomUUID(),anotherLabelId=randomUUID(),foreignLabelId=randomUUID();
    await pool.query('INSERT INTO public.labels(workspace_id,id,name) VALUES($1,$2,$3)',[denied.workspaceId,foreignLabelId,'Fictional foreign label']);
    await assert.rejects(pool.query('INSERT INTO public.transaction_labels(workspace_id,transaction_id,label_id) VALUES($1,$2,$3)',[ledgerOwner.workspaceId,spent.id,foreignLabelId]),{code:'23503'});
    await assert.rejects(pool.query('INSERT INTO public.transaction_labels(workspace_id,transaction_id,label_id) VALUES($1,$2,$3)',[denied.workspaceId,spent.id,foreignLabelId]),{code:'23503'});
    await inTransaction(pool,async client=>{
      const initial=await probeCombinedInventoryInSnapshot(client,ledgerOwner);assert.equal(initial.labels,0);assert.equal(initial.transactionLabels,0);assert.equal(initial.monthlyBudgets,0);
      await inTransaction(pool,async writer=>{
        await writer.query('INSERT INTO public.labels(workspace_id,id,name) VALUES($1,$2,$3)',[ledgerOwner.workspaceId,labelId,'Fictional label']);
        await writer.query('INSERT INTO public.transaction_labels(workspace_id,transaction_id,label_id) VALUES($1,$2,$3)',[ledgerOwner.workspaceId,spent.id,labelId]);
        await writer.query('INSERT INTO public.labels(workspace_id,id,name) VALUES($1,$2,$3)',[ledgerOwner.workspaceId,anotherLabelId,'Fictional second label']);
        await writer.query('INSERT INTO public.transaction_labels(workspace_id,transaction_id,label_id) VALUES($1,$2,$3),($1,$4,$5)',[ledgerOwner.workspaceId,spent.id,anotherLabelId,tx.id,labelId]);
      });
      const pinned=JSON.parse(await readCombinedCandidateInSnapshot(client,ledgerOwner));
      assert.deepEqual(pinned.inventory,initial);assert.deepEqual(pinned.inrLedger.labels,[]);assert.deepEqual(pinned.inrLedger.transactionLabels,[]);
    },true);
    const changed=await inTransaction(pool,c=>probeCombinedInventoryInSnapshot(c,ledgerOwner),true);
    assert.equal(changed.labels,2);assert.equal(changed.transactionLabels,3);assert.equal(changed.monthlyBudgets,0);
    const labeled=JSON.parse(await readCombinedCandidate(pool,ledgerOwner));assert.deepEqual(labeled.inventory,changed);
    assert.deepEqual(labeled.inrLedger.labels,[{id:labelId,name:'Fictional label'},{id:anotherLabelId,name:'Fictional second label'}].sort((a,b)=>a.id.localeCompare(b.id)));
    assert.deepEqual(labeled.inrLedger.transactionLabels,[{transactionId:spent.id,labelId},{transactionId:spent.id,labelId:anotherLabelId},{transactionId:tx.id,labelId}].sort((a,b)=>a.transactionId.localeCompare(b.transactionId)||a.labelId.localeCompare(b.labelId)));
    assert.deepEqual(labeled.inrLedger.accounts,ledger.inrLedger.accounts);assert.deepEqual(labeled.inrLedger.transactions,ledger.inrLedger.transactions);
    // All three planning tables are independently counted, no inferred posting.
    const goalId=randomUUID(),paymentId=randomUUID(),cancelledId=randomUUID(),foreignGoalId=randomUUID(),foreignPaymentId=randomUUID();
    const archive='2026-08-01T00:00:00.000Z';
    await pool.query("INSERT INTO public.savings_goals(workspace_id,id,title,target_paise,saved_paise) VALUES($1,$2,'Fictional foreign goal',1000,0)",[denied.workspaceId,foreignGoalId]);
    await pool.query("INSERT INTO public.planned_payments(workspace_id,id,title,amount_paise,due_date) VALUES($1,$2,'Fictional foreign payment',1000,'2026-08-01')",[denied.workspaceId,foreignPaymentId]);
    await assert.rejects(pool.query("INSERT INTO public.monthly_budgets(workspace_id,category_id,month,limit_paise) VALUES($1,$2,'2026-08',1000)",[denied.workspaceId,category.id]),{code:'23503'});
    await inTransaction(pool,async client=>{
      const initial=await probeCombinedInventoryInSnapshot(client,ledgerOwner);assert.deepEqual(initial,changed);
      await inTransaction(pool,async writer=>{
        await writer.query("INSERT INTO public.monthly_budgets(workspace_id,category_id,month,limit_paise,version) VALUES($1,$2,'2026-08',9000000000000000,2)",[ledgerOwner.workspaceId,category.id]);
        await writer.query("INSERT INTO public.savings_goals(workspace_id,id,title,target_paise,saved_paise,target_date,archived_at,version) VALUES($1,$2,'Fictional goal',1000,1500,NULL,$3,3)",[ledgerOwner.workspaceId,goalId,archive]);
        await writer.query("INSERT INTO public.planned_payments(workspace_id,id,title,amount_paise,due_date,note,status,version) VALUES($1,$2,'Fictional planned payment',999,'2099-12-31','=Fictional note','planned',1),($1,$3,'Fictional cancelled payment',500,'2026-08-01','','cancelled',2)",[ledgerOwner.workspaceId,paymentId,cancelledId]);
      });
      const pinned=JSON.parse(await readCombinedCandidateInSnapshot(client,ledgerOwner));assert.deepEqual(pinned.inventory,initial);
      assert.deepEqual(pinned.inrLedger.transactionLabels,labeled.inrLedger.transactionLabels);
      assert.deepEqual(pinned.planning,{currencyCode:'INR',minorDigits:2,monthlyBudgets:[],savingsGoals:[],plannedPayments:[],recurringReminders:[],transactionTemplates:[]});
    },true);
    const planned=JSON.parse(await readCombinedCandidate(pool,ledgerOwner));
    assert.equal(planned.inventory.monthlyBudgets,1);assert.equal(planned.inventory.savingsGoals,1);assert.equal(planned.inventory.plannedPayments,2);
    assert.deepEqual(planned.planning,{currencyCode:'INR',minorDigits:2,monthlyBudgets:[{categoryId:category.id,categoryKind:'expense',month:'2026-08',limitPaise:'9000000000000000',version:2}],
      savingsGoals:[{id:goalId,title:'Fictional goal',targetPaise:'1000',savedPaise:'1500',targetDate:null,archivedAt:archive,version:3}],
      plannedPayments:[{id:paymentId,title:'Fictional planned payment',amountPaise:'999',dueDate:'2099-12-31',note:'=Fictional note',status:'planned',version:1},
        {id:cancelledId,title:'Fictional cancelled payment',amountPaise:'500',dueDate:'2026-08-01',note:'',status:'cancelled',version:2}].sort((a,b)=>a.id.localeCompare(b.id)),recurringReminders:[],transactionTemplates:[]});
    assert.deepEqual(planned.inrLedger,labeled.inrLedger);
    // Actual persisted reminder and template snapshots, no posting or scheduler.
    const reminderId=randomUUID(),templateId=randomUUID();
    await pool.query("INSERT INTO public.recurring_reminders(workspace_id,id,title,amount_paise,anchor_day,next_due_date) VALUES($1,$2,'Fictional foreign reminder',100,1,'2026-09-01')",[denied.workspaceId,randomUUID()]);
    await assert.rejects(pool.query("INSERT INTO public.transaction_templates(workspace_id,id,title,kind,account_id,account_version,category_id,category_version,amount_paise) VALUES($1,$2,'Fictional foreign template','expense',$3,1,$4,1,100)",[denied.workspaceId,randomUUID(),card.id,category.id]),{code:'23503'});
    await inTransaction(pool,async client=>{
      const initial=await probeCombinedInventoryInSnapshot(client,ledgerOwner);assert.equal(initial.recurringReminders,0);assert.equal(initial.transactionTemplates,0);
      await inTransaction(pool,async writer=>{
        await writer.query("INSERT INTO public.recurring_reminders(workspace_id,id,title,amount_paise,note,anchor_day,next_due_date,last_completed_due_date,archived_at,version) VALUES($1,$2,'Fictional reminder',9000000000000000,'=Fictional note',31,'2026-02-28','2026-01-31',$3,3)",[ledgerOwner.workspaceId,reminderId,archive]);
        await writer.query("INSERT INTO public.transaction_templates(workspace_id,id,title,kind,account_id,account_version,category_id,category_version,amount_paise,notes,archived_at,version) VALUES($1,$2,'Fictional template','expense',$3,1,$4,1,1001,'=Fictional note',$5,2)",[ledgerOwner.workspaceId,templateId,card.id,category.id,archive]);
      });
      const pinned=JSON.parse(await readCombinedCandidateInSnapshot(client,ledgerOwner));assert.deepEqual(pinned.inventory,initial);assert.deepEqual(pinned.planning,planned.planning);
    },true);
    const recurring=JSON.parse(await readCombinedCandidate(pool,ledgerOwner));
    assert.equal(recurring.inventory.recurringReminders,1);assert.equal(recurring.inventory.transactionTemplates,1);
    assert.deepEqual(recurring.planning,{...planned.planning,recurringReminders:[{id:reminderId,title:'Fictional reminder',amountPaise:'9000000000000000',note:'=Fictional note',anchorDay:31,nextDueDate:'2026-02-28',lastCompletedDueDate:'2026-01-31',archivedAt:archive,version:3}],
      transactionTemplates:[{id:templateId,title:'Fictional template',kind:'expense',accountId:card.id,accountVersion:1,categoryId:category.id,categoryVersion:1,amountPaise:'1001',notes:'=Fictional note',archivedAt:archive,version:2}]});
    assert.deepEqual(recurring.inrLedger,planned.inrLedger);
    assert.equal(recurring.inrLedger.accounts.find((a:{id:string})=>a.id===card.id).version,2);
    assert.equal(recurring.inrLedger.categories.find((c:{id:string})=>c.id===category.id).version,2);
    // Actual scoped preferences preserve JSON, not a query or applied rule.
    const filterId=randomUUID(),emptyFilterId=randomUUID(),ruleId=randomUUID();
    const filter={accountId:card.id.toUpperCase(),categoryId:category.id,kind:'expense',search:'=Fictional search',includeVoided:false,from:'2028-02-29',to:'2028-02-29'};
    await pool.query("INSERT INTO public.saved_history_filters(workspace_id,user_id,id,name,filters) VALUES($1,$2,$3,'Fictional foreign filter','{}'::jsonb)",[denied.workspaceId,denied.userId,randomUUID()]);
    await assert.rejects(pool.query("INSERT INTO public.category_rules(workspace_id,id,name,needle,kind,category_id) VALUES($1,$2,'Fictional foreign rule','Fictional needle','expense',$3)",[denied.workspaceId,randomUUID(),category.id]),{code:'23503'});
    await inTransaction(pool,async client=>{
      const initial=await probeCombinedInventoryInSnapshot(client,ledgerOwner);assert.equal(initial.savedHistoryFilters,0);assert.equal(initial.categoryRules,0);
      await inTransaction(pool,async writer=>{
        await writer.query("INSERT INTO public.saved_history_filters(workspace_id,user_id,id,name,filters,version) VALUES($1,$2,$3,'Fictional filter',$4::jsonb,2),($1,$2,$5,'Fictional empty filter','{}'::jsonb,1)",[ledgerOwner.workspaceId,ledgerOwner.userId,filterId,JSON.stringify(filter),emptyFilterId]);
        await writer.query("INSERT INTO public.category_rules(workspace_id,id,name,needle,kind,category_id,version) VALUES($1,$2,'Fictional rule','=Fictional needle','expense',$3,3)",[ledgerOwner.workspaceId,ruleId,category.id]);
      });
      const pinned=JSON.parse(await readCombinedCandidateInSnapshot(client,ledgerOwner));assert.deepEqual(pinned.inventory,initial);assert.deepEqual(pinned.preferences,{savedHistoryFilters:[],categoryRules:[]});
    },true);
    const preferences=JSON.parse(await readCombinedCandidate(pool,ledgerOwner));assert.equal(preferences.inventory.savedHistoryFilters,2);assert.equal(preferences.inventory.categoryRules,1);
    assert.deepEqual(preferences.preferences,{savedHistoryFilters:[{id:filterId,name:'Fictional filter',filters:filter,version:2},{id:emptyFilterId,name:'Fictional empty filter',filters:{},version:1}].sort((a,b)=>a.id.localeCompare(b.id)),
      categoryRules:[{id:ruleId,name:'Fictional rule',needle:'=Fictional needle',kind:'expense',categoryId:category.id,version:3}]});
    assert.deepEqual(preferences.inrLedger,recurring.inrLedger);assert.deepEqual(preferences.planning,recurring.planning);
    await assert.rejects(pool.query("INSERT INTO public.saved_history_filters(workspace_id,user_id,id,name,filters) VALUES($1,$2,$3,'FICTIONAL FILTER','{}'::jsonb)",[ledgerOwner.workspaceId,ledgerOwner.userId,randomUUID()]),{code:'23505'});
    // Malformed JSON may exist at SQL level but is never silently reconstructed.
    const invalidId=randomUUID();
    await pool.query("INSERT INTO public.saved_history_filters(workspace_id,user_id,id,name,filters) VALUES($1,$2,$3,'Fictional unknown filter',$4::jsonb)",[ledgerOwner.workspaceId,ledgerOwner.userId,invalidId,JSON.stringify({limit:100})]);
    await assert.rejects(readCombinedCandidate(pool,ledgerOwner),{code:'combined_candidate_unavailable'});
    await pool.query('DELETE FROM public.saved_history_filters WHERE workspace_id=$1 AND user_id=$2 AND id=$3',[ledgerOwner.workspaceId,ledgerOwner.userId,invalidId]);
    // Same workspace but another verified owner: independent total count cannot
    // be satisfied by requesting owner's filtered rows; fail closed (no leak).
    const otherOwner=await owner();
    await pool.query('UPDATE public.memberships SET workspace_id=$1 WHERE user_id=$2',[ledgerOwner.workspaceId,otherOwner.userId]);
    await pool.query("INSERT INTO public.saved_history_filters(workspace_id,user_id,id,name,filters) VALUES($1,$2,$3,'Fictional other owner filter','{}'::jsonb)",[ledgerOwner.workspaceId,otherOwner.userId,randomUUID()]);
    assert.equal((await inTransaction(pool,c=>probeCombinedInventoryInSnapshot(c,ledgerOwner),true)).savedHistoryFilters,3);
    await assert.rejects(readCombinedCandidate(pool,ledgerOwner),{code:'combined_candidate_unavailable'});
    await pool.query('DELETE FROM public.saved_history_filters WHERE workspace_id=$1 AND user_id=$2',[ledgerOwner.workspaceId,otherOwner.userId]);
    await pool.query('UPDATE public.memberships SET workspace_id=$1 WHERE user_id=$2',[otherOwner.workspaceId,otherOwner.userId]);
    // Actual exclusion writer creates immutable evidence and preserves balances.
    await assert.rejects(pool.query('INSERT INTO public.reporting_exclusion_events(workspace_id,transaction_id,transaction_version,actor_id,excluded) VALUES($1,$2,2,$3,true)',[ledgerOwner.workspaceId,spent.id,otherOwner.userId]),{code:'23503'});
    await inTransaction(pool,async client=>{
      const initial=await probeCombinedInventoryInSnapshot(client,ledgerOwner);assert.equal(initial.reportingExclusionEvents,0);
      await inTransaction(pool,async writer=>{
        assert.deepEqual(await setReportingExclusion(writer,ledgerOwner,spent.id,{excluded:true,version:spent.version}),{excluded:true,version:spent.version+1,changed:true});
        const edited=await updateTransaction(writer,ledgerOwner.workspaceId,spent.id,spent.version+1,{kind:'expense',accountId:card.id,categoryId:category.id,amount:'2.00',occurredAt:'2026-08-02T00:00:00.000Z',notes:'Fictional expense'});
        assert.deepEqual(await setReportingExclusion(writer,ledgerOwner,spent.id,{excluded:false,version:edited.version}),{excluded:false,version:spent.version+3,changed:true});
      });
      const pinned=JSON.parse(await readCombinedCandidateInSnapshot(client,ledgerOwner));assert.deepEqual(pinned.inventory,initial);assert.deepEqual(pinned.reportingExclusions,preferences.reportingExclusions);
    },true);
    const exclusions=JSON.parse(await readCombinedCandidate(pool,ledgerOwner));assert.equal(exclusions.inventory.reportingExclusionEvents,2);
    const actualEvents=(await pool.query(`SELECT transaction_id AS "transactionId",transaction_version AS "transactionVersion",actor_id AS "actorId",excluded,
       to_char(changed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "changedAt" FROM public.reporting_exclusion_events WHERE workspace_id=$1 ORDER BY transaction_id,transaction_version`,[ledgerOwner.workspaceId])).rows;
    assert.deepEqual(exclusions.reportingExclusions.events,actualEvents);
    assert.deepEqual(actualEvents.map(e=>[e.transactionId,e.transactionVersion,e.actorId,e.excluded]),[[spent.id,spent.version+1,ledgerOwner.userId,true],[spent.id,spent.version+3,ledgerOwner.userId,false]]);
    assert.deepEqual(exclusions.reportingExclusions.current.find((e:{transactionId:string})=>e.transactionId===spent.id),{transactionId:spent.id,...await readReportingExclusion(pool,ledgerOwner,spent.id)});
    assert.deepEqual(exclusions.inrLedger.accounts,preferences.inrLedger.accounts);assert.deepEqual(exclusions.preferences,preferences.preferences);
    assert.deepEqual(exclusions.inrLedger.transactions,preferences.inrLedger.transactions.map((t:{id:string;version:number})=>t.id===spent.id?{...t,version:spent.version+3}:t));
    await pool.query('INSERT INTO public.reporting_exclusion_events(workspace_id,transaction_id,transaction_version,actor_id,excluded) VALUES($1,$2,99,$3,true)',[ledgerOwner.workspaceId,spent.id,ledgerOwner.userId]);
    await assert.rejects(readCombinedCandidate(pool,ledgerOwner),{code:'combined_candidate_unavailable'});
    await pool.query('DELETE FROM public.reporting_exclusion_events WHERE workspace_id=$1 AND transaction_id=$2 AND transaction_version=99',[ledgerOwner.workspaceId,spent.id]);
    // Valid history on a subsequently voided expense stays readable.
    const historyOwner=await owner(),historyAccount=await makeAccount(historyOwner,'Fictional history cash','cash','100.00');
    const historyCategory=(await categories(pool,historyOwner.workspaceId)).find(c=>c.kind==='expense')!;
    const historyTx=await inTransaction(pool,c=>createTransaction(c,historyOwner.workspaceId,{kind:'expense',accountId:historyAccount.id,categoryId:historyCategory.id,amount:'1.00',occurredAt:'2026-08-02T00:00:00.000Z',notes:'Fictional history'}));
    await inTransaction(pool,async c=>{
      await setReportingExclusion(c,historyOwner,historyTx.id,{excluded:true,version:historyTx.version});
      await voidTransaction(c,historyOwner.workspaceId,historyTx.id,historyTx.version+1);
    });
    const historical=JSON.parse(await readCombinedCandidate(pool,historyOwner));
    assert.equal(historical.reportingExclusions.events.length,1);assert.deepEqual(historical.reportingExclusions.current[0],{transactionId:historyTx.id,version:historyTx.version+2,excluded:true,eligible:false});
    // A same-workspace other actor is not exported or silently ignored.
    const actorOwner=await owner(),actorAccount=await makeAccount(actorOwner,'Fictional actor cash','cash','10.00');
    const actorCategory=(await categories(pool,actorOwner.workspaceId)).find(c=>c.kind==='expense')!;
    const actorTx=await inTransaction(pool,c=>createTransaction(c,actorOwner.workspaceId,{kind:'expense',accountId:actorAccount.id,categoryId:actorCategory.id,amount:'1.00',occurredAt:'2026-08-02T00:00:00.000Z',notes:'Fictional actor'}));
    await pool.query('UPDATE public.memberships SET workspace_id=$1 WHERE user_id=$2',[actorOwner.workspaceId,otherOwner.userId]);
    await inTransaction(pool,c=>setReportingExclusion(c,{workspaceId:actorOwner.workspaceId,userId:otherOwner.userId},actorTx.id,{excluded:true,version:actorTx.version}));
    assert.equal((await inTransaction(pool,c=>probeCombinedInventoryInSnapshot(c,actorOwner),true)).reportingExclusionEvents,1);
    await assert.rejects(readCombinedCandidate(pool,actorOwner),{code:'combined_candidate_unavailable'});
    // Real split write service records exact history. Current and previous
    // allocations stay distinct through replacement, clear and reapply.
    const splitService=expenseCategorySplitService(pool,{hosted:false,localTest:true,enabled:true});
    const alternate=(await categories(pool,ledgerOwner.workspaceId)).find(c=>c.kind==='expense'&&c.id!==category.id)!;assert.ok(alternate);
    const firstAmounts=[{categoryId:category.id,amountPaise:'50'},{categoryId:alternate.id,amountPaise:'150'}].sort((a,b)=>a.categoryId.localeCompare(b.categoryId));
    const secondAmounts=[{categoryId:category.id,amountPaise:'75'},{categoryId:alternate.id,amountPaise:'125'}].sort((a,b)=>a.categoryId.localeCompare(b.categoryId));
    const firstVersion=spent.version+3;
    await assert.rejects(splitService.replace(empty,randomUUID(),{transactionId:spent.id,version:firstVersion,allocations:firstAmounts}),{code:'not_found'});
    await inTransaction(pool,async client=>{
      const initial=await probeCombinedInventoryInSnapshot(client,ledgerOwner);assert.equal(initial.expenseCategorySplitEvents,0);
      const key=randomUUID(),payload={transactionId:spent.id,version:firstVersion,allocations:firstAmounts};
      const first=await splitService.replace(ledgerOwner,key,payload);assert.ok(first.changed);assert.equal(first.version,firstVersion+1);
      assert.deepEqual(await splitService.replace(ledgerOwner,key,payload),first);
      await assert.rejects(splitService.replace(ledgerOwner,randomUUID(),payload),{code:'stale_version'});
      const pinned=JSON.parse(await readCombinedCandidateInSnapshot(client,ledgerOwner));assert.deepEqual(pinned.inventory,initial);assert.deepEqual(pinned.expenseCategorySplits,{headers:[],allocations:[],events:[]});
    },true);
    const second=await splitService.replace(ledgerOwner,randomUUID(),{transactionId:spent.id,version:firstVersion+1,allocations:secondAmounts});assert.equal(second.version,firstVersion+2);
    const cleared=await splitService.clear(ledgerOwner,randomUUID(),{transactionId:spent.id,version:second.version});assert.equal(cleared.version,firstVersion+3);
    const clearDoc=JSON.parse(await readCombinedCandidate(pool,ledgerOwner));
    assert.equal(clearDoc.inventory.expenseCategorySplits,0);assert.equal(clearDoc.inventory.expenseCategoryAllocations,0);assert.equal(clearDoc.inventory.expenseCategorySplitEvents,3);
    assert.deepEqual(clearDoc.expenseCategorySplits.events.map((e:{allocations:unknown})=>e.allocations),[firstAmounts,secondAmounts,[]]);
    const reapplied=await splitService.replace(ledgerOwner,randomUUID(),{transactionId:spent.id,version:cleared.version,allocations:firstAmounts});assert.equal(reapplied.version,firstVersion+4);
    // An archived allocation category remains historical data, not an invitation to edit it.
    await pool.query('UPDATE public.categories SET archived_at=$3,version=version+1 WHERE workspace_id=$1 AND id=$2',[ledgerOwner.workspaceId,alternate.id,archive]);
    const splitDoc=JSON.parse(await readCombinedCandidate(pool,ledgerOwner));
    assert.equal(splitDoc.inventory.expenseCategorySplits,1);assert.equal(splitDoc.inventory.expenseCategoryAllocations,2);assert.equal(splitDoc.inventory.expenseCategorySplitEvents,4);
    assert.deepEqual(splitDoc.expenseCategorySplits.headers,[{transactionId:spent.id,kind:'expense',amountPaise:'200',originalCategoryId:category.id}]);
    assert.deepEqual(splitDoc.expenseCategorySplits.allocations,firstAmounts.map(a=>({transactionId:spent.id,kind:'expense',...a})));
    const actualSplitEvents=(await pool.query(`SELECT transaction_id AS "transactionId",transaction_version AS "transactionVersion",actor_id AS "actorId",allocations,
      to_char(changed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "changedAt" FROM public.expense_category_split_events WHERE workspace_id=$1 ORDER BY transaction_id,transaction_version`,[ledgerOwner.workspaceId])).rows;
    assert.deepEqual(splitDoc.expenseCategorySplits.events,actualSplitEvents);
    assert.deepEqual(actualSplitEvents.map(e=>[e.transactionVersion,e.actorId,e.allocations]),[[firstVersion+1,ledgerOwner.userId,firstAmounts],[firstVersion+2,ledgerOwner.userId,secondAmounts],[firstVersion+3,ledgerOwner.userId,[]],[firstVersion+4,ledgerOwner.userId,firstAmounts]]);
    assert.deepEqual((await splitService.read(ledgerOwner,spent.id)).allocations,firstAmounts);
    assert.deepEqual(splitDoc.inrLedger.accounts,exclusions.inrLedger.accounts);
    assert.deepEqual(splitDoc.reportingExclusions.events,exclusions.reportingExclusions.events);
    assert.equal(splitDoc.releaseReady,false);assert.equal(splitDoc.completePersonalExport,false);
    // Malformed JSON accepted by the storage shape constraint cannot pass the candidate.
    await pool.query("UPDATE public.expense_category_split_events SET allocations='[{}]'::jsonb WHERE workspace_id=$1 AND transaction_id=$2 AND transaction_version=$3",[ledgerOwner.workspaceId,spent.id,reapplied.version]);
    await assert.rejects(readCombinedCandidate(pool,ledgerOwner),{code:'combined_candidate_unavailable'});
    await pool.query('UPDATE public.expense_category_split_events SET allocations=$4::jsonb WHERE workspace_id=$1 AND transaction_id=$2 AND transaction_version=$3',[ledgerOwner.workspaceId,spent.id,reapplied.version,JSON.stringify(firstAmounts)]);
    await pool.query('DELETE FROM public.expense_category_split_events WHERE workspace_id=$1 AND transaction_id=$2 AND transaction_version=$3',[ledgerOwner.workspaceId,spent.id,reapplied.version]);
    await assert.rejects(readCombinedCandidate(pool,ledgerOwner),{code:'combined_candidate_unavailable'});
    // Separate ordinary active split followed by a legitimate void retains exact allocations.
    const splitVoidOwner=await owner(),splitVoidAccount=await makeAccount(splitVoidOwner,'Fictional split void cash','cash','10.00');
    const splitVoidCategories=(await categories(pool,splitVoidOwner.workspaceId)).filter(c=>c.kind==='expense');assert.ok(splitVoidCategories.length>=2);
    const splitVoidTx=await inTransaction(pool,c=>createTransaction(c,splitVoidOwner.workspaceId,{kind:'expense',accountId:splitVoidAccount.id,categoryId:splitVoidCategories[0].id,amount:'2.00',occurredAt:'2026-08-02T00:00:00.000Z',notes:'Fictional void split'}));
    const voidAmounts=[{categoryId:splitVoidCategories[0].id,amountPaise:'80'},{categoryId:splitVoidCategories[1].id,amountPaise:'120'}].sort((a,b)=>a.categoryId.localeCompare(b.categoryId));
    const beforeVoid=await splitService.replace(splitVoidOwner,randomUUID(),{transactionId:splitVoidTx.id,version:splitVoidTx.version,allocations:voidAmounts});
    await inTransaction(pool,c=>voidTransaction(c,splitVoidOwner.workspaceId,splitVoidTx.id,beforeVoid.version));
    const afterVoid=JSON.parse(await readCombinedCandidate(pool,splitVoidOwner));assert.equal(afterVoid.expenseCategorySplits.events.length,1);
    assert.deepEqual((await splitService.read(splitVoidOwner,splitVoidTx.id)).allocations,voidAmounts);assert.equal((await splitService.read(splitVoidOwner,splitVoidTx.id)).editable,false);
    // Same-workspace other actor cannot be exported or treated as a zero count.
    const splitActorOwner=await owner(),splitOtherOwner=await owner(),splitActorAccount=await makeAccount(splitActorOwner,'Fictional split actor cash','cash','10.00');
    const actorCategories=(await categories(pool,splitActorOwner.workspaceId)).filter(c=>c.kind==='expense');assert.ok(actorCategories.length>=2);
    const splitActorTx=await inTransaction(pool,c=>createTransaction(c,splitActorOwner.workspaceId,{kind:'expense',accountId:splitActorAccount.id,categoryId:actorCategories[0].id,amount:'1.00',occurredAt:'2026-08-02T00:00:00.000Z',notes:'Fictional split actor'}));
    assert.equal(JSON.parse(await readCombinedCandidate(pool,splitActorOwner)).inventory.expenseCategorySplitEvents,0);
    await pool.query('UPDATE public.memberships SET workspace_id=$1 WHERE user_id=$2',[splitActorOwner.workspaceId,splitOtherOwner.userId]);
    const actorAmounts=[{categoryId:actorCategories[0].id,amountPaise:'40'},{categoryId:actorCategories[1].id,amountPaise:'60'}];
    await splitService.replace({workspaceId:splitActorOwner.workspaceId,userId:splitOtherOwner.userId},randomUUID(),{transactionId:splitActorTx.id,version:splitActorTx.version,allocations:actorAmounts});
    const actorCounts=await inTransaction(pool,c=>probeCombinedInventoryInSnapshot(c,splitActorOwner),true);
    assert.equal(actorCounts.expenseCategorySplitEvents,1);assert.equal(actorCounts.reportingExclusionEvents,0);
    await assert.rejects(readCombinedCandidate(pool,splitActorOwner),{code:'combined_candidate_unavailable'});
    const unrelated=await inTransaction(pool,c=>probeCombinedInventoryInSnapshot(c,empty),true);
    assert.equal(unrelated.labels,0);assert.equal(unrelated.transactionLabels,0);assert.equal(unrelated.monthlyBudgets,0);assert.equal(unrelated.savingsGoals,0);assert.equal(unrelated.plannedPayments,0);assert.equal(unrelated.recurringReminders,0);assert.equal(unrelated.transactionTemplates,0);assert.equal(unrelated.savedHistoryFilters,0);assert.equal(unrelated.categoryRules,0);assert.equal(unrelated.reportingExclusionEvents,0);assert.equal(unrelated.expenseCategorySplitEvents,0);assert.equal(unrelated.expenseCategorySplits,0);assert.equal(unrelated.expenseCategoryAllocations,0);
    assert.equal(await readPersonalCsv(pool,empty),beforeSchemas);
  }finally{await pool.end();}
});
