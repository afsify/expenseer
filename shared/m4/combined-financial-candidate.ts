import { z } from 'zod';
import { accountKinds,directions,transactionKinds } from '../contracts.ts';
import { MAX_PAISE,rupeeInput,validLedgerDate } from '../money.ts';
import { formatQuoteAmount,previewManualFx } from './manual-fx.ts';
import { summarizeManualDebt } from './manual-debt.ts';
import { summarizeManualInvestments } from './manual-investments.ts';
import { summarizeManualCardStatements } from './manual-card-statements.ts';

/** Candidate contract ONLY. Not a production export, backup, importer, permit,
 * writer or authentication check. A future independently authorized reader
 * must supply one snapshot and independently measured workspace-wide counts;
 * caller assertions cannot establish database completeness or authorization.
 * Existing v2/v3/legacy and mutually exclusive storage gates stay unchanged. */
const id=z.uuid().transform(v=>v.toLowerCase());
const scope=z.strictObject({workspaceId:id,userId:id});
const timestamp=z.iso.datetime({precision:3}).refine(validLedgerDate);
const date=z.string().length(10).refine(v=>validLedgerDate(v+'T00:00:00Z'));
const version=z.number().int().min(1).max(2147483647);
const name=z.string().min(1).max(80).refine(v=>!v.includes('\0'));
const integer=z.string().regex(/^(?:0|-?[1-9][0-9]*)(?![\s\S])/);
const signed=integer.max(17).pipe(z.string().refine(v=>BigInt(v)>=-MAX_PAISE&&BigInt(v)<=MAX_PAISE));
const nonnegative=signed.refine(v=>BigInt(v)>=0n);
const positive=signed.refine(v=>BigInt(v)>0n);
const negative=signed.refine(v=>BigInt(v)<0n);
const currency=z.enum(['AED','EUR','GBP','JPY','KWD','USD']);
const digits=z.union([z.literal(0),z.literal(2),z.literal(3)]);
const precision={AED:2,EUR:2,GBP:2,JPY:0,KWD:3,USD:2} as const;
const workspace=scope.extend({name:z.string().min(1).max(80),currencyCode:z.literal('INR'),locale:z.literal('en-IN'),timeZone:z.literal('Asia/Kolkata'),createdAt:timestamp,showArchivedAccounts:z.boolean()});
const account=scope.extend({id,name,kind:z.enum(accountKinds),currencyCode:z.literal('INR'),minorDigits:z.literal(2),
  openingMinor:signed,balanceMinor:integer.max(21),archivedAt:timestamp.nullable(),version,createdAt:timestamp});
const category=scope.extend({id,name,kind:z.enum(directions),archivedAt:timestamp.nullable(),version});
const transaction=scope.extend({id,kind:z.enum(transactionKinds),currencyCode:z.literal('INR'),minorDigits:z.literal(2),
  accountId:id,destinationId:id.nullable(),categoryId:id.nullable(),amountMinor:positive,occurredAt:timestamp,voidedAt:timestamp.nullable(),
  notes:z.string().max(500).refine(v=>!v.includes('\0')),version,createdAt:timestamp});
// Migration 003 persists no timestamp or version for labels or links.
const label=scope.extend({id,name:z.string().refine(v=>[...v].length>=1&&[...v].length<=40&&!v.includes('\0')&&v===v.replace(/^ +| +$/g,''))});
const transactionLabel=scope.extend({transactionId:id,labelId:id});
// Planning rows are manual records, not extra ledger postings or balances.
const month=z.string().regex(/^20[0-9]{2}-(0[1-9]|1[0-2])$/).length(7);
const planningDate=date.refine(v=>v>='2000-01-01'&&v<='2099-12-31');
const planningTitle=z.string().refine(v=>{const n=[...v.replace(/^ +| +$/g,'')].length;return n>=1&&n<=80&&!v.includes('\0');});
const monthlyBudget=scope.extend({categoryId:id,categoryKind:z.literal('expense'),month,limitPaise:positive,version});
const savingsGoal=scope.extend({id,title:planningTitle,targetPaise:positive,savedPaise:nonnegative,targetDate:planningDate.nullable(),archivedAt:timestamp.nullable(),version});
const plannedPayment=scope.extend({id,title:planningTitle,amountPaise:positive,dueDate:planningDate,note:z.string().refine(v=>[...v].length<=300&&!v.includes('\0')),status:z.enum(['planned','completed','cancelled']),version});
// Persisted monthly reminder anchor and historical template references only.
// No scheduler, inferred payment, forecast or template execution.
const recurringReminder=scope.extend({id,title:planningTitle,amountPaise:positive,note:z.string().refine(v=>[...v].length<=300&&!v.includes('\0')),
  anchorDay:z.number().int().min(1).max(31),nextDueDate:planningDate,lastCompletedDueDate:planningDate.nullable(),archivedAt:timestamp.nullable(),version})
  .refine(r=>r.lastCompletedDueDate===null||r.lastCompletedDueDate<r.nextDueDate);
const transactionTemplate=scope.extend({id,title:planningTitle,kind:z.enum(directions),accountId:id,accountVersion:version,categoryId:id,categoryVersion:version,
  amountPaise:positive,notes:z.string().refine(v=>[...v].length<=500&&!v.includes('\0')),archivedAt:timestamp.nullable(),version});
// Stored canonical filter shape mirrors the existing input contract without
// trimming/reconstructing persisted values or applying the search/rule.
const storedText=(max:number)=>z.string().min(1).max(max).refine(v=>v===v.trim()&&[...v].every(c=>{const code=c.charCodeAt(0);return code>=32&&(code<127||code>159);}));
const storedFilters=z.strictObject({accountId:z.uuid().optional(),categoryId:z.uuid().optional(),kind:z.enum(transactionKinds).optional(),
  search:z.string().min(1).max(120).refine(v=>v===v.trim()&&!v.includes('\0')).optional(),includeVoided:z.boolean().optional(),
  from:planningDate.optional(),to:planningDate.optional()}).refine(v=>!v.from||!v.to||v.from<=v.to);
const savedHistoryFilter=scope.extend({id,name:storedText(60),filters:storedFilters,version});
const categoryRule=scope.extend({id,name:storedText(60),needle:storedText(120),kind:z.enum(directions),categoryId:id,version});
// Immutable reporting status evidence. Version order is authoritative; the
// transaction can legitimately have later edits or a void after any event.
const reportingExclusionEvent=scope.extend({transactionId:id,transactionVersion:version.refine(v=>v>1),actorId:id,excluded:z.boolean(),changedAt:timestamp});
// Current split storage and immutable historical allocation snapshots.
// No persisted version or timestamp on header/allocation rows.
const expenseSplit=scope.extend({transactionId:id,kind:z.literal('expense'),amountPaise:positive,originalCategoryId:id});
const expenseAllocation=scope.extend({transactionId:id,categoryId:id,kind:z.literal('expense'),amountPaise:positive});
const historicalAllocation=z.strictObject({categoryId:id,amountPaise:positive});
const splitEvent=scope.extend({transactionId:id,transactionVersion:version.refine(v=>v>1),actorId:id,
  allocations:z.array(historicalAllocation).max(8),changedAt:timestamp});
const foreignAccount=scope.extend({id,name,kind:z.enum(accountKinds),currencyCode:currency,minorDigits:digits,openingMinor:signed,version,archivedAt:timestamp.nullable(),createdAt:timestamp});
const foreignTransfer=scope.extend({id,sourceId:id,targetId:id,sourceCurrency:currency,targetCurrency:currency,sourceDigits:digits,targetDigits:digits,
  debitMinor:negative,creditMinor:positive,rateTargetMajorPerSourceMajor:z.string().max(22),rounded:z.boolean(),occurredAt:timestamp,recordedAt:timestamp});
const debt=scope.extend({id,label:name,openingDate:date,openingPrincipalPaise:positive});
const repayment=scope.extend({id,debtId:id,date,principalPaise:nonnegative,interestAndFeesPaise:nonnegative});
const holding=scope.extend({id,label:name,acquiredDate:date,historicalCostPaise:nonnegative});
const valuation=scope.extend({id,holdingId:id,date,recordedValuePaise:nonnegative});
const statement=scope.extend({id,accountId:id,periodStart:date,periodEnd:date,dueDate:date,billedAmountPaise:nonnegative,billedPrincipalPaise:nonnegative.nullable(),minimumDueAtIssuePaise:nonnegative.nullable()});
const credit=scope.extend({id,accountId:id,statementId:id,creditedDate:date,amountCreditedPaise:positive});
const caps={accounts:1000,categories:1000,transactions:5000,labels:1000,transactionLabels:50000,monthlyBudgets:10000,savingsGoals:1000,plannedPayments:5000,recurringReminders:5000,transactionTemplates:5000,savedHistoryFilters:10,categoryRules:10,reportingExclusionEvents:20000,expenseCategorySplits:5000,expenseCategoryAllocations:40000,expenseCategorySplitEvents:20000,foreignOpeningAccounts:1000,foreignTransferRecords:1000,
  debts:100,repayments:1000,holdings:100,valuations:1000,statements:120,credits:1000} as const;
const count=(max:number)=>z.number().int().min(0).max(max);
const inventory=z.strictObject({
  workspace:z.literal(1),accounts:count(caps.accounts),categories:count(caps.categories),transactions:count(caps.transactions),
  labels:count(caps.labels),transactionLabels:count(caps.transactionLabels),monthlyBudgets:count(caps.monthlyBudgets),savingsGoals:count(caps.savingsGoals),plannedPayments:count(caps.plannedPayments),
  recurringReminders:count(caps.recurringReminders),transactionTemplates:count(caps.transactionTemplates),savedHistoryFilters:count(caps.savedHistoryFilters),categoryRules:count(caps.categoryRules),reportingExclusionEvents:count(caps.reportingExclusionEvents),
  foreignOpeningAccounts:count(caps.foreignOpeningAccounts),foreignTransferRecords:count(caps.foreignTransferRecords),
  debts:count(caps.debts),repayments:count(caps.repayments),holdings:count(caps.holdings),valuations:count(caps.valuations),
  statements:count(caps.statements),credits:count(caps.credits),
  // All declared table counts are independently measured by the fixture
  // reader. This is NOT an authorization, backup or release contract.
  expenseCategorySplits:count(caps.expenseCategorySplits),expenseCategoryAllocations:count(caps.expenseCategoryAllocations),expenseCategorySplitEvents:count(caps.expenseCategorySplitEvents),
});
const rows=z.strictObject({accounts:z.array(account).max(caps.accounts),categories:z.array(category).max(caps.categories),transactions:z.array(transaction).max(caps.transactions),
  labels:z.array(label).max(caps.labels),transactionLabels:z.array(transactionLabel).max(caps.transactionLabels),
  monthlyBudgets:z.array(monthlyBudget).max(caps.monthlyBudgets),savingsGoals:z.array(savingsGoal).max(caps.savingsGoals),plannedPayments:z.array(plannedPayment).max(caps.plannedPayments),
  recurringReminders:z.array(recurringReminder).max(caps.recurringReminders),transactionTemplates:z.array(transactionTemplate).max(caps.transactionTemplates),
  savedHistoryFilters:z.array(savedHistoryFilter).max(caps.savedHistoryFilters),categoryRules:z.array(categoryRule).max(caps.categoryRules),
  reportingExclusionEvents:z.array(reportingExclusionEvent).max(caps.reportingExclusionEvents),
  expenseCategorySplits:z.array(expenseSplit).max(caps.expenseCategorySplits),expenseCategoryAllocations:z.array(expenseAllocation).max(caps.expenseCategoryAllocations),expenseCategorySplitEvents:z.array(splitEvent).max(caps.expenseCategorySplitEvents),
  foreignOpeningAccounts:z.array(foreignAccount).max(caps.foreignOpeningAccounts),foreignTransferRecords:z.array(foreignTransfer).max(caps.foreignTransferRecords),
  debts:z.array(debt).max(caps.debts),repayments:z.array(repayment).max(caps.repayments),holdings:z.array(holding).max(caps.holdings),
  valuations:z.array(valuation).max(caps.valuations),statements:z.array(statement).max(caps.statements),credits:z.array(credit).max(caps.credits)});
const input=z.strictObject({scope,workspace,capturedAt:timestamp,manualAsOf:date,syntheticOnly:z.literal(true),sameSnapshotConfirmed:z.literal(true),
  inventoryMeasured:z.literal(true),inventory,rows});
type Owner=z.infer<typeof scope>;
function fail():never{throw new RangeError('Complete declared financial record candidate unavailable.');}
function same(owner:Owner,row:Owner){if(row.workspaceId!==owner.workspaceId||row.userId!==owner.userId)fail();}
function order<T extends {id:string}>(list:T[]){return [...list].sort((a,b)=>a.id.localeCompare(b.id));}
function withoutScope<T extends Owner>(row:T){const {workspaceId,userId,...fields}=row;void workspaceId;void userId;return fields;}
function mapById<T extends {id:string}>(items:T[]){return new Map(items.map(x=>[x.id,x]));}

/** A deterministic narrow combined candidate. No false claim of complete
 * personal export: validates all declared feature counts and does
 * not prove independently observed completeness, schema readiness, operational
 * recovery, economic-item nonoverlap or authorization. Operational/security
 * records (auth, session, credentials, grants, idempotency responses) are not
 * export data. Existing ledger activity is preserved including voids and
 * future-dated manual entries; manual records are bounded by supplied as-of. */
export function buildCombinedFinancialCandidate(rawOwner:unknown,rawInput:unknown){
  const owner=scope.parse(rawOwner),item=input.parse(rawInput);
  same(owner,item.scope);same(owner,item.workspace);
  if(item.manualAsOf>item.capturedAt.slice(0,10))fail();
  for(const key of Object.keys(caps) as (keyof typeof caps)[]){
    const list=item.rows[key];
    if(list.length!==item.inventory[key]||new Set(list.map(r=>'id' in r?r.id:'transactionVersion' in r?r.transactionId+':'+r.transactionVersion:'transactionId' in r?('labelId' in r?r.transactionId+':'+r.labelId:'categoryId' in r?r.transactionId+':'+r.categoryId:r.transactionId):r.month+':'+r.categoryId)).size!==list.length)fail();
    for(const row of list)same(owner,row);
  }
  const r=item.rows,accounts=mapById(r.accounts),categories=mapById(r.categories),balances=new Map(r.accounts.map(a=>[a.id,BigInt(a.openingMinor)]));
  const labels=mapById(r.labels),transactions=mapById(r.transactions);
  for(const link of r.transactionLabels)if(!labels.has(link.labelId)||!transactions.has(link.transactionId))fail();
  for(const budget of r.monthlyBudgets)if(categories.get(budget.categoryId)?.kind!==budget.categoryKind)fail();
  // Stored reference versions may legitimately be stale after account/category edits.
  for(const template of r.transactionTemplates)if(!accounts.has(template.accountId)||categories.get(template.categoryId)?.kind!==template.kind)fail();
  for(const saved of r.savedHistoryFilters){
    const f=saved.filters;
    if((f.accountId&&!accounts.has(f.accountId.toLowerCase()))||(f.categoryId&&!categories.has(f.categoryId.toLowerCase())))fail();
  }
  if(new Set(r.savedHistoryFilters.map(f=>f.name.toLowerCase())).size!==r.savedHistoryFilters.length)fail();
  for(const rule of r.categoryRules)if(categories.get(rule.categoryId)?.kind!==rule.kind)fail();
  const exclusionEvents=[...r.reportingExclusionEvents].sort((a,b)=>a.transactionId.localeCompare(b.transactionId)||a.transactionVersion-b.transactionVersion);
  const exclusionState=new Map<string,boolean>();
  for(const event of exclusionEvents){
    const tx=transactions.get(event.transactionId);
    if(event.actorId!==owner.userId||!tx||event.transactionVersion>tx.version||event.excluded===(exclusionState.get(event.transactionId)??false)
      ||(event.transactionVersion===tx.version&&(tx.kind!=='expense'||tx.voidedAt!==null)))fail();
    exclusionState.set(event.transactionId,event.excluded);
  }
  const splitHeaders=new Map(r.expenseCategorySplits.map(h=>[h.transactionId,h]));
  const allocationsByTransaction=new Map<string,z.infer<typeof expenseAllocation>[]>();
  const orderedAllocations=[...r.expenseCategoryAllocations].sort((a,b)=>a.transactionId.localeCompare(b.transactionId)||a.categoryId.localeCompare(b.categoryId));
  for(const allocation of orderedAllocations){
    if(!splitHeaders.has(allocation.transactionId)||categories.get(allocation.categoryId)?.kind!=='expense')fail();
    const list=allocationsByTransaction.get(allocation.transactionId)??[];list.push(allocation);allocationsByTransaction.set(allocation.transactionId,list);
  }
  const shape=(list:readonly {categoryId:string;amountPaise:string}[])=>list.map(a=>({categoryId:a.categoryId,amountPaise:a.amountPaise}));
  function sumAllocations(list:readonly {categoryId:string;amountPaise:string}[]){
    if(list.length<2||list.length>8||new Set(list.map(a=>a.categoryId)).size!==list.length||list.some(a=>categories.get(a.categoryId)?.kind!=='expense'))fail();
    const total=list.reduce((sum,a)=>sum+BigInt(a.amountPaise),0n);
    if(total>MAX_PAISE)fail();return total.toString();
  }
  for(const header of splitHeaders.values()){
    const tx=transactions.get(header.transactionId);
    if(!tx||tx.kind!=='expense'||tx.categoryId!==header.originalCategoryId||tx.amountMinor!==header.amountPaise
      ||categories.get(header.originalCategoryId)?.kind!=='expense'||sumAllocations(allocationsByTransaction.get(header.transactionId)??[])!==header.amountPaise)fail();
  }
  const splitEvents=[...r.expenseCategorySplitEvents].sort((a,b)=>a.transactionId.localeCompare(b.transactionId)||a.transactionVersion-b.transactionVersion);
  const exclusionRevisions=new Set(exclusionEvents.map(e=>e.transactionId+':'+e.transactionVersion));
  const latestSplit=new Map<string,z.infer<typeof historicalAllocation>[]>();
  for(const event of splitEvents){
    const tx=transactions.get(event.transactionId),prior=latestSplit.get(event.transactionId)??[];
    if(event.actorId!==owner.userId||!tx||event.transactionVersion>tx.version||exclusionRevisions.has(event.transactionId+':'+event.transactionVersion)
      ||(event.transactionVersion===tx.version&&(tx.kind!=='expense'||tx.voidedAt!==null)))fail();
    if(event.allocations.length){
      const total=sumAllocations(event.allocations);
      // Existing writer persists category-id order; no normalization of historical evidence.
      if(event.allocations.some((a,i)=>i>0&&a.categoryId.localeCompare(event.allocations[i-1].categoryId)<=0))fail();
      // Header pins amount until a clear. Amount can change only after clear.
      if(prior.length&&(sumAllocations(prior)!==total||JSON.stringify(prior)===JSON.stringify(event.allocations)))fail();
    }else if(!prior.length)fail();
    latestSplit.set(event.transactionId,event.allocations);
  }
  for(const [txId,latest] of latestSplit){
    if((latest.length>0)!==splitHeaders.has(txId)||JSON.stringify(latest)!==JSON.stringify(shape(allocationsByTransaction.get(txId)??[])))fail();
  }
  for(const header of splitHeaders.values())if(!latestSplit.has(header.transactionId))fail();
  // Exact existing read state, not report aggregation or an event replay.
  const reportingExclusions=order(r.transactions).map(t=>({transactionId:t.id,version:t.version,excluded:exclusionState.get(t.id)??false,
    eligible:t.kind==='expense'&&t.voidedAt===null}));
  for(const tx of r.transactions){
    if(!accounts.has(tx.accountId))fail();
    const amount=BigInt(tx.amountMinor);
    if(tx.kind==='transfer'){
      if(tx.categoryId!==null||tx.destinationId===null||tx.destinationId===tx.accountId||!accounts.has(tx.destinationId))fail();
      if(tx.voidedAt===null)balances.set(tx.destinationId,balances.get(tx.destinationId)!+amount);
    }else if(tx.destinationId!==null||tx.categoryId===null||categories.get(tx.categoryId)?.kind!==tx.kind)fail();
    if(tx.voidedAt===null)balances.set(tx.accountId,balances.get(tx.accountId)!+(tx.kind==='income'?amount:-amount));
  }
  for(const a of r.accounts)if(balances.get(a.id)!.toString()!==a.balanceMinor)fail();
  const foreign=mapById(r.foreignOpeningAccounts),delta=new Map(r.foreignOpeningAccounts.map(a=>[a.id,0n]));
  for(const a of r.foreignOpeningAccounts)if(precision[a.currencyCode]!==a.minorDigits)fail();
  for(const tx of r.foreignTransferRecords){
    const source=foreign.get(tx.sourceId),target=foreign.get(tx.targetId);
    if(!source||!target||source.id===target.id||source.currencyCode===target.currencyCode||source.currencyCode!==tx.sourceCurrency||target.currencyCode!==tx.targetCurrency
      ||source.minorDigits!==tx.sourceDigits||target.minorDigits!==tx.targetDigits)fail();
    const quote=previewManualFx({sourceAmount:formatQuoteAmount(-BigInt(tx.debitMinor),tx.sourceDigits),sourceDigits:tx.sourceDigits,targetDigits:tx.targetDigits,rateTargetMajorPerSourceMajor:tx.rateTargetMajorPerSourceMajor});
    if(quote.targetMinor!==tx.creditMinor||quote.rounded!==tx.rounded)fail();
    delta.set(source.id,delta.get(source.id)!+BigInt(tx.debitMinor));delta.set(target.id,delta.get(target.id)!+BigInt(tx.creditMinor));
  }
  const foreignProjections=order(r.foreignOpeningAccounts).map(a=>({accountId:a.id,currencyCode:a.currencyCode,minorDigits:a.minorDigits,openingMinor:a.openingMinor,
    transferDeltaMinor:delta.get(a.id)!.toString(),projectedMinor:(BigInt(a.openingMinor)+delta.get(a.id)!).toString()}));
  const debts=mapById(r.debts),statements=mapById(r.statements);
  if(r.repayments.some(p=>!debts.has(p.debtId))||r.credits.some(c=>statements.get(c.statementId)?.accountId!==c.accountId)
    ||r.statements.some(s=>accounts.get(s.accountId)?.kind!=='credit_card'))fail();
  const debtProjections=order(r.debts).map(d=>summarizeManualDebt(owner,{asOf:item.manualAsOf,debt:{...owner,id:d.id,openingDate:d.openingDate,
    openingPrincipal:rupeeInput(d.openingPrincipalPaise)},repayments:r.repayments.filter(p=>p.debtId===d.id).map(p=>({...owner,id:p.id,debtId:p.debtId,date:p.date,
      principal:rupeeInput(p.principalPaise),interestAndFees:rupeeInput(p.interestAndFeesPaise)}))}));
  const investmentProjection=summarizeManualInvestments(owner,{asOf:item.manualAsOf,holdings:r.holdings.map(h=>({...owner,id:h.id,acquiredDate:h.acquiredDate,historicalCost:rupeeInput(h.historicalCostPaise)})),
    valuations:r.valuations.map(v=>({...owner,id:v.id,holdingId:v.holdingId,date:v.date,recordedValue:rupeeInput(v.recordedValuePaise)}))});
  const cardProjections=[...new Set(r.statements.map(s=>s.accountId))].sort().map(accountId=>summarizeManualCardStatements(owner,{
    account:{...owner,accountId,kind:'credit_card',currency:'INR'},asOf:item.manualAsOf,
    statements:r.statements.filter(s=>s.accountId===accountId).map(s=>({...owner,id:s.id,accountId,periodStart:s.periodStart,periodEnd:s.periodEnd,dueDate:s.dueDate,
      billedAmount:rupeeInput(s.billedAmountPaise),billedPrincipal:s.billedPrincipalPaise===null?null:rupeeInput(s.billedPrincipalPaise),
      minimumDueAtIssue:s.minimumDueAtIssuePaise===null?null:rupeeInput(s.minimumDueAtIssuePaise)})),
    credits:r.credits.filter(c=>c.accountId===accountId).map(c=>({...owner,id:c.id,accountId,statementId:c.statementId,creditedDate:c.creditedDate,amountCredited:rupeeInput(c.amountCreditedPaise)}))}));
  const document={
    format:'personal-financial-records-v4-candidate' as const,syntheticOnly:true as const,releaseReady:false as const,
    completePersonalExport:false as const,completeForDeclaredInputInventory:true as const,actualNetWorthAvailable:false as const,
    mixedCurrencyTotalAvailable:false as const,capturedAt:item.capturedAt,manualAsOf:item.manualAsOf,
    inventory:item.inventory,workspace:withoutScope(item.workspace),
    inrLedger:{currencyCode:'INR' as const,minorDigits:2 as const,accounts:order(r.accounts).map(withoutScope),categories:order(r.categories).map(withoutScope),transactions:order(r.transactions).map(withoutScope),
      labels:order(r.labels).map(withoutScope),transactionLabels:[...r.transactionLabels].sort((a,b)=>a.transactionId.localeCompare(b.transactionId)||a.labelId.localeCompare(b.labelId)).map(withoutScope)},
    planning:{currencyCode:'INR' as const,minorDigits:2 as const,monthlyBudgets:[...r.monthlyBudgets].sort((a,b)=>a.month.localeCompare(b.month)||a.categoryId.localeCompare(b.categoryId)).map(withoutScope),
      savingsGoals:order(r.savingsGoals).map(withoutScope),plannedPayments:order(r.plannedPayments).map(withoutScope),recurringReminders:order(r.recurringReminders).map(withoutScope),transactionTemplates:order(r.transactionTemplates).map(withoutScope)},
    reportingExclusions:{events:exclusionEvents.map(withoutScope),current:reportingExclusions},
    expenseCategorySplits:{headers:[...r.expenseCategorySplits].sort((a,b)=>a.transactionId.localeCompare(b.transactionId)).map(withoutScope),allocations:orderedAllocations.map(withoutScope),events:splitEvents.map(withoutScope)},
    preferences:{savedHistoryFilters:order(r.savedHistoryFilters).map(withoutScope),categoryRules:order(r.categoryRules).map(withoutScope)},
    foreignOpeningAccounts:order(r.foreignOpeningAccounts).map(withoutScope),foreignTransferRecords:order(r.foreignTransferRecords).map(withoutScope),foreignAccountProjections:foreignProjections,
    manualDebt:{currencyCode:'INR' as const,minorDigits:2 as const,debts:order(r.debts).map(withoutScope),repayments:order(r.repayments).map(withoutScope),projections:debtProjections},
    manualInvestment:{currencyCode:'INR' as const,minorDigits:2 as const,holdings:order(r.holdings).map(withoutScope),valuations:order(r.valuations).map(withoutScope),projection:investmentProjection},
    manualCard:{currencyCode:'INR' as const,minorDigits:2 as const,statements:order(r.statements).map(withoutScope),credits:order(r.credits).map(withoutScope),projections:cardProjections},
  };
  const body=JSON.stringify(document,null,2)+'\n';
  if(new TextEncoder().encode(body).byteLength>32*1024*1024)fail();
  return body;
}
