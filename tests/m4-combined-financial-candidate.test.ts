import assert from 'node:assert/strict';
import test from 'node:test';
import { buildCombinedFinancialCandidate } from '../shared/m4/combined-financial-candidate.ts';

const id=(n:number)=>'10000000-0000-4000-8000-'+String(n).padStart(12,'0');
const owner={workspaceId:id(1),userId:id(2)},other={workspaceId:id(3),userId:id(4)};
const createdAt='2026-01-01T00:00:00.000Z',occurredAt='2026-02-01T00:00:00.000Z',capturedAt='2026-03-01T12:00:00.000Z';
const baseAccount={...owner,currencyCode:'INR',minorDigits:2,version:1,archivedAt:null,createdAt};
const cash={...baseAccount,id:id(10),name:'Fictional cash',kind:'cash',openingMinor:'10000',balanceMinor:'9500'};
const card={...baseAccount,version:2,id:id(11),name:'Fictional card',kind:'credit_card',openingMinor:'-5000',balanceMinor:'-4200'};
const category={...owner,id:id(20),name:'Fictional expense',kind:'expense',archivedAt:null,version:2};
const income={...category,id:id(21),name:'Fictional income',kind:'income'};
const archivedCategory={...category,id:id(22),name:'Fictional archived expense',archivedAt:capturedAt};
const baseTx={...owner,currencyCode:'INR',minorDigits:2,occurredAt,createdAt,voidedAt:null,notes:'=Fictional formula-looking note',version:1};
const earned={...baseTx,id:id(30),kind:'income',accountId:cash.id,destinationId:null,categoryId:income.id,amountMinor:'500'};
const transfer={...baseTx,id:id(31),kind:'transfer',accountId:cash.id,destinationId:card.id,categoryId:null,amountMinor:'1000'};
const spent={...baseTx,id:id(32),kind:'expense',accountId:card.id,destinationId:null,categoryId:category.id,amountMinor:'200',version:7};
const voided={...spent,id:id(33),amountMinor:'900',voidedAt:capturedAt,version:2};
const labelOne={...owner,id:id(34),name:'=Fictional label'},labelTwo={...owner,id:id(35),name:'Fictional other label'};
const linkOne={...owner,transactionId:spent.id,labelId:labelOne.id},linkTwo={...owner,transactionId:spent.id,labelId:labelTwo.id},linkThree={...owner,transactionId:voided.id,labelId:labelOne.id};
const budget={...owner,categoryId:category.id,categoryKind:'expense',month:'2026-02',limitPaise:'9000000000000000',version:2};
const otherBudget={...budget,month:'2026-01',limitPaise:'1000',version:1};
const goal={...owner,id:id(36),title:'Fictional goal',targetPaise:'1000',savedPaise:'1500',targetDate:null,archivedAt:capturedAt,version:3};
const payment={...owner,id:id(37),title:'Fictional completed',amountPaise:'999',dueDate:'2026-02-28',note:'=Fictional note',status:'completed',version:2};
const futurePayment={...payment,id:id(38),status:'planned',dueDate:'2099-12-31',version:1};
const cancelledPayment={...payment,id:id(39),status:'cancelled',version:2};
const reminder={...owner,id:id(73),title:'Fictional reminder',amountPaise:'9000000000000000',note:'=Fictional recurring note',anchorDay:31,nextDueDate:'2026-02-28',lastCompletedDueDate:'2026-01-31',archivedAt:capturedAt,version:3};
const template={...owner,id:id(74),title:'Fictional template',kind:'expense',accountId:card.id,accountVersion:1,categoryId:category.id,categoryVersion:1,amountPaise:'1001',notes:'=Fictional template note',archivedAt:capturedAt,version:2};
const savedFilter={...owner,id:id(75),name:'Fictional historical filter',filters:{accountId:card.id,categoryId:category.id,kind:'expense',search:'=Fictional search',includeVoided:false,from:'2028-02-29',to:'2028-02-29'},version:2};
const emptyFilter={...owner,id:id(76),name:'Fictional empty filter',filters:{},version:1};
const rule={...owner,id:id(77),name:'Fictional category rule',needle:'=Fictional needle',kind:'expense',categoryId:category.id,version:3};
const excluded={...owner,transactionId:spent.id,transactionVersion:2,actorId:owner.userId,excluded:true,changedAt:createdAt};
const restored={...excluded,transactionVersion:4,excluded:false,changedAt:capturedAt};
const header={...owner,transactionId:spent.id,kind:'expense',amountPaise:'200',originalCategoryId:category.id};
const oldAmounts=[{categoryId:category.id,amountPaise:'50'},{categoryId:archivedCategory.id,amountPaise:'150'}];
const currentAmounts=[{categoryId:category.id,amountPaise:'75'},{categoryId:archivedCategory.id,amountPaise:'125'}];
const splitFirst={...owner,transactionId:spent.id,transactionVersion:5,actorId:owner.userId,allocations:oldAmounts,changedAt:createdAt};
const splitClear={...splitFirst,transactionVersion:6,allocations:[],changedAt:capturedAt};
const splitCurrent={...splitFirst,transactionVersion:7,allocations:currentAmounts,changedAt:capturedAt};
const allocations=currentAmounts.map(a=>({...owner,transactionId:spent.id,kind:'expense',...a}));
const foreignBase={...owner,kind:'cash',version:1,archivedAt:null,createdAt};
const usd={...foreignBase,id:id(40),name:'Fictional USD',currencyCode:'USD',minorDigits:2,openingMinor:'10000'};
const jpy={...foreignBase,id:id(41),name:'Fictional JPY',currencyCode:'JPY',minorDigits:0,openingMinor:'0'};
const pair={...owner,id:id(42),sourceId:usd.id,targetId:jpy.id,sourceCurrency:'USD',targetCurrency:'JPY',sourceDigits:2,targetDigits:0,
  debitMinor:'-125',creditMinor:'188',rateTargetMajorPerSourceMajor:'150.5',rounded:true,occurredAt,recordedAt:capturedAt};
const debt={...owner,id:id(50),label:'Fictional principal',openingDate:'2026-01-01',openingPrincipalPaise:'10003'};
const repayment={...owner,id:id(51),debtId:debt.id,date:'2026-02-01',principalPaise:'2001',interestAndFeesPaise:'101'};
const holding={...owner,id:id(60),label:'=Fictional holding',acquiredDate:'2026-01-01',historicalCostPaise:'5001'};
const otherHolding={...holding,id:id(61),label:'Fictional unvalued holding',historicalCostPaise:'100'};
const valuation={...owner,id:id(62),holdingId:holding.id,date:'2026-02-02',recordedValuePaise:'0'};
const statement={...owner,id:id(70),accountId:card.id,periodStart:'2026-01-01',periodEnd:'2026-01-31',dueDate:'2026-02-10',
  billedAmountPaise:'10003',billedPrincipalPaise:'9002',minimumDueAtIssuePaise:'1001'};
const otherStatement={...statement,id:id(71),periodStart:'2026-02-01',periodEnd:'2026-02-28',dueDate:'2026-03-10',billedPrincipalPaise:null,minimumDueAtIssuePaise:null};
const credit={...owner,id:id(72),accountId:card.id,statementId:statement.id,creditedDate:'2026-02-01',amountCreditedPaise:'4001'};
const rows={accounts:[card,cash],categories:[income,category,archivedCategory],transactions:[voided,spent,transfer,earned],labels:[labelTwo,labelOne],transactionLabels:[linkThree,linkTwo,linkOne],monthlyBudgets:[budget,otherBudget],savingsGoals:[goal],plannedPayments:[cancelledPayment,futurePayment,payment],recurringReminders:[reminder],transactionTemplates:[template],savedHistoryFilters:[emptyFilter,savedFilter],categoryRules:[rule],reportingExclusionEvents:[restored,excluded],expenseCategorySplits:[header],expenseCategoryAllocations:[...allocations].reverse(),expenseCategorySplitEvents:[splitCurrent,splitClear,splitFirst],foreignOpeningAccounts:[jpy,usd],foreignTransferRecords:[pair],
  debts:[debt],repayments:[repayment],holdings:[otherHolding,holding],valuations:[valuation],statements:[otherStatement,statement],credits:[credit]};
const inventory={workspace:1,accounts:2,categories:3,transactions:4,foreignOpeningAccounts:2,foreignTransferRecords:1,debts:1,repayments:1,holdings:2,valuations:1,statements:2,credits:1,
  labels:2,transactionLabels:3,monthlyBudgets:2,savingsGoals:1,plannedPayments:3,recurringReminders:1,transactionTemplates:1,savedHistoryFilters:2,categoryRules:1,
  reportingExclusionEvents:2,expenseCategorySplits:1,expenseCategoryAllocations:2,expenseCategorySplitEvents:3};
const input={scope:owner,workspace:{...owner,name:'Fictional workspace',currencyCode:'INR',locale:'en-IN',timeZone:'Asia/Kolkata',createdAt,showArchivedAccounts:true},
  capturedAt,manualAsOf:'2026-03-01',syntheticOnly:true,sameSnapshotConfirmed:true,inventoryMeasured:true,inventory,rows};
const build=(change:Record<string,unknown>={})=>buildCombinedFinancialCandidate(owner,{...input,...change});
const doc=(change:Record<string,unknown>={})=>JSON.parse(build(change));

test('exact candidate namespaces preserve supplied records, immutable metadata, separate recomputed projections and explicit non-release',()=>{
  const body=build(),d=JSON.parse(body);
  assert.equal(d.format,'personal-financial-records-v4-candidate');assert.equal(d.syntheticOnly,true);assert.equal(d.releaseReady,false);
  assert.equal(d.completePersonalExport,false);assert.equal(d.completeForDeclaredInputInventory,true);assert.equal(d.actualNetWorthAvailable,false);assert.equal(d.mixedCurrencyTotalAvailable,false);
  assert.deepEqual(d.inventory,inventory);assert.equal(d.workspace.name,input.workspace.name);assert.equal(d.workspace.showArchivedAccounts,true);
  assert.ok(!body.includes(owner.workspaceId));
  assert.ok(!JSON.stringify({...d,reportingExclusions:{...d.reportingExclusions,events:[]},expenseCategorySplits:{...d.expenseCategorySplits,events:[]}}).includes(owner.userId));
  assert.deepEqual(d.inrLedger.accounts.map((a:{id:string;balanceMinor:string})=>[a.id,a.balanceMinor]),[[cash.id,'9500'],[card.id,'-4200']]);
  assert.equal(d.inrLedger.accounts[0].createdAt,createdAt);assert.equal(d.inrLedger.categories.length,3);assert.ok(d.inrLedger.categories.every((c:Record<string,unknown>)=>!Object.hasOwn(c,'createdAt')));assert.equal(d.inrLedger.transactions.length,4);
  assert.deepEqual(d.inrLedger.labels,[{id:labelOne.id,name:labelOne.name},{id:labelTwo.id,name:labelTwo.name}]);
  assert.deepEqual(d.inrLedger.transactionLabels,[{transactionId:spent.id,labelId:labelOne.id},{transactionId:spent.id,labelId:labelTwo.id},{transactionId:voided.id,labelId:labelOne.id}]);
  const strip=(r:Record<string,unknown>)=>Object.fromEntries(Object.entries(r).filter(([k])=>k!=='workspaceId'&&k!=='userId'));
  assert.deepEqual(d.planning,{currencyCode:'INR',minorDigits:2,monthlyBudgets:[otherBudget,budget].map(strip),savingsGoals:[goal].map(strip),plannedPayments:[payment,futurePayment,cancelledPayment].map(strip),recurringReminders:[reminder].map(strip),transactionTemplates:[template].map(strip)});
  assert.deepEqual(d.expenseCategorySplits,{headers:[header].map(strip),allocations:allocations.map(strip),events:[splitFirst,splitClear,splitCurrent].map(strip)});
  assert.deepEqual(d.reportingExclusions.events,[excluded,restored].map(strip));
  assert.deepEqual(d.reportingExclusions.current,[earned,transfer,spent,voided].map(t=>({transactionId:t.id,version:t.version,excluded:false,eligible:t.kind==='expense'&&t.voidedAt===null})));
  assert.deepEqual(d.preferences,{savedHistoryFilters:[savedFilter,emptyFilter].map(strip),categoryRules:[rule].map(strip)});
  assert.equal(d.inrLedger.transactions[3].voidedAt,capturedAt);assert.equal(d.inrLedger.transactions[3].version,2);assert.equal(d.inrLedger.transactions[0].notes,earned.notes);
  assert.equal(d.foreignTransferRecords[0].rateTargetMajorPerSourceMajor,'150.5');assert.equal(d.foreignTransferRecords[0].recordedAt,capturedAt);
  assert.deepEqual(d.foreignAccountProjections.map((p:{currencyCode:string;projectedMinor:string})=>[p.currencyCode,p.projectedMinor]),[['USD','9875'],['JPY','188']]);
  assert.equal(d.manualDebt.repayments[0].interestAndFeesPaise,'101');assert.equal(d.manualDebt.projections[0].remainingPrincipalPaise,'8002');
  assert.equal(d.manualInvestment.holdings[0].label,holding.label);assert.equal(d.manualInvestment.valuations[0].recordedValuePaise,'0');
  assert.equal(d.manualInvestment.projection.totalRecordedValuePaise,null);assert.equal(d.manualInvestment.projection.missingValuationCount,1);
  assert.equal(d.manualCard.projections[0].statements[0].remainingRecordedStatementPaise,'6002');assert.equal(d.manualCard.projections[0].statements[1].remainingRecordedStatementPaise,'10003');
  assert.equal(d.manualCard.projections[0].aggregateAcrossStatementsAvailable,false);assert.equal(d.manualCard.projections[0].lenderPayoffAvailable,false);
  assert.equal(build(),body);
});

test('every declared inventory count is required; never fill unknown or missing counts with zero',()=>{
  for(const key of Object.keys(inventory) as (keyof typeof inventory)[]){
    assert.throws(()=>build({inventory:{...inventory,[key]:inventory[key]+1}}));
    const incomplete:Record<string,unknown>={...inventory};delete incomplete[key];
    assert.throws(()=>build({inventory:incomplete}));
  }
  assert.throws(()=>build({inventory:{...inventory,unrecognizedFeature:0}}));
  assert.throws(()=>build({inventoryMeasured:false}));assert.throws(()=>build({sameSnapshotConfirmed:false}));
  assert.throws(()=>build({syntheticOnly:false}));
  assert.throws(()=>build({rows:{...rows,transactions:rows.transactions.slice(0,3)}}));
  assert.throws(()=>build({rows:{...rows,credits:[]}}));
});

test('rejects mixed scope, duplicate IDs and disguised standalone documents without scoped rows',()=>{
  assert.throws(()=>buildCombinedFinancialCandidate(other,input));
  assert.throws(()=>build({scope:other}));assert.throws(()=>build({workspace:{...input.workspace,userId:other.userId}}));
  for(const key of Object.keys(rows) as (keyof typeof rows)[]){
    const list=rows[key];
    assert.throws(()=>build({rows:{...rows,[key]:[{...list[0],workspaceId:other.workspaceId},...list.slice(1)]}}));
    assert.throws(()=>build({rows:{...rows,[key]:[{...list[0],userId:other.userId},...list.slice(1)]}}));
    assert.throws(()=>build({rows:{...rows,[key]:[...list,list[0]]},inventory:{...inventory,[key]:list.length+1}}));
  }
  assert.throws(()=>build({rows:{...rows,debts:[{format:'manual-debt-fixture-v1',fixtureOnly:true}]}}));
  assert.throws(()=>build({rows:{...rows,manualCard:{format:'manual-card-statement-fixture-v1'}}}));
});

test('rejects inconsistent INR ledger links, signed projections, FX rate, precision and pair scope',()=>{
  assert.throws(()=>build({rows:{...rows,accounts:[{...cash,balanceMinor:'9501'},card]}}));
  for(const changed of [{accountId:id(99)},{destinationId:cash.id},{categoryId:category.id}]){
    assert.throws(()=>build({rows:{...rows,transactions:[earned,{...transfer,...changed},spent,voided]}}));
  }
  assert.throws(()=>build({rows:{...rows,transactions:[{...earned,categoryId:category.id},transfer,spent,voided]}}));
  for(const changed of [{targetId:id(99)},{targetCurrency:'EUR'},{creditMinor:'189'},{rounded:false},{debitMinor:'125'},{rateTargetMajorPerSourceMajor:'0'}]){
    assert.throws(()=>build({rows:{...rows,foreignTransferRecords:[{...pair,...changed}]}}));
  }
  assert.throws(()=>build({rows:{...rows,foreignOpeningAccounts:[usd,{...jpy,minorDigits:2}]}}));
  assert.throws(()=>build({rows:{...rows,transactions:[{...earned,amountMinor:'9000000000000001'},transfer,spent,voided]}}));
});

test('label composite links preserve voided history and reject orphan refs, duplicate pairs and fabricated metadata',()=>{
  for(const patch of [{transactionId:id(99)},{labelId:id(99)}])
    assert.throws(()=>build({rows:{...rows,transactionLabels:[{...linkOne,...patch},linkTwo,linkThree]}}));
  assert.throws(()=>build({rows:{...rows,transactionLabels:[linkOne,linkOne,linkThree]}}));
  assert.throws(()=>build({rows:{...rows,labels:[{...labelOne,createdAt},labelTwo]}}));
  assert.throws(()=>build({rows:{...rows,transactionLabels:[{...linkOne,version:1},linkTwo,linkThree]}}));
  assert.throws(()=>build({rows:{...rows,labels:[{...labelOne,name:' '},labelTwo]}}));
});

test('manual planning records preserve stored metadata and reject invalid composite keys, references, paise and dates',()=>{
  for(const patch of [{categoryId:id(99)},{categoryId:income.id},{categoryKind:'income'},{month:'2026-13'},{month:'1999-02'},{limitPaise:'9000000000000001'},{limitPaise:'0'},{version:0}])
    assert.throws(()=>build({rows:{...rows,monthlyBudgets:[{...budget,...patch},otherBudget]}}));
  assert.throws(()=>build({rows:{...rows,monthlyBudgets:[budget,budget]}}));
  for(const patch of [{targetPaise:'0'},{savedPaise:'-1'},{targetDate:'2100-01-01'},{targetDate:'2026-02-30'},{createdAt}])
    assert.throws(()=>build({rows:{...rows,savingsGoals:[{...goal,...patch}]}}));
  for(const patch of [{amountPaise:'0'},{dueDate:'1999-12-31'},{status:'paid'},{note:'x'.repeat(301)},{createdAt}])
    assert.throws(()=>build({rows:{...rows,plannedPayments:[{...payment,...patch},futurePayment,cancelledPayment]}}));
});

test('recurring and template records preserve stored dates and historical versions without executing them',()=>{
  for(const patch of [{anchorDay:0},{anchorDay:32},{nextDueDate:'2026-02-30'},{lastCompletedDueDate:'2026-02-28'},{lastCompletedDueDate:'1999-12-31'},{amountPaise:'0'},{note:'x'.repeat(301)},{version:0},{createdAt}])
    assert.throws(()=>build({rows:{...rows,recurringReminders:[{...reminder,...patch}]}}));
  for(const patch of [{kind:'transfer'},{accountId:id(99)},{categoryId:id(99)},{categoryId:income.id},{accountVersion:0},{categoryVersion:0},{amountPaise:'9000000000000001'},{notes:'x'.repeat(501)},{createdAt}])
    assert.throws(()=>build({rows:{...rows,transactionTemplates:[{...template,...patch}]}}));
  assert.equal(doc().planning.transactionTemplates[0].accountVersion,1);assert.equal(doc().inrLedger.accounts.find((a:{id:string})=>a.id===card.id).version,2);
  assert.equal(doc().planning.transactionTemplates[0].categoryVersion,1);assert.equal(doc().inrLedger.categories.find((c:{id:string})=>c.id===category.id).version,2);
});

test('stored preferences reject unknown JSON, invalid references and duplicate scoped names; never apply filters or rules',()=>{
  for(const patch of [{limit:100},{workspaceId:owner.workspaceId},{kind:'unknown'},{search:'x'.repeat(121)},{search:' padded '},{from:'2028-02-30'},{to:'2028-02-28'},{includeVoided:'true'},{accountId:id(99)},{categoryId:id(99)}])
    assert.throws(()=>build({rows:{...rows,savedHistoryFilters:[{...savedFilter,filters:{...savedFilter.filters,...patch}},emptyFilter]}}));
  assert.throws(()=>build({rows:{...rows,savedHistoryFilters:[savedFilter,{...emptyFilter,name:savedFilter.name.toUpperCase()}]}}));
  for(const patch of [{needle:''},{needle:' padded '},{kind:'transfer'},{categoryId:income.id},{categoryId:id(99)},{version:0},{createdAt}])
    assert.throws(()=>build({rows:{...rows,categoryRules:[{...rule,...patch}]}}));
});

test('reporting event history uses revision order and retains later edits or voids without applying report totals',()=>{
  for(const patch of [{transactionId:id(99)},{transactionVersion:1},{transactionVersion:5},{actorId:other.userId},{excluded:false},{changedAt:'2026-02-30T00:00:00.000Z'}])
    assert.throws(()=>build({rows:{...rows,reportingExclusionEvents:[{...excluded,...patch},restored]}}));
  assert.throws(()=>build({rows:{...rows,reportingExclusionEvents:[excluded,{...restored,excluded:true}]}}));
  assert.throws(()=>build({rows:{...rows,reportingExclusionEvents:[excluded,excluded]}}));
  assert.throws(()=>build({rows:{...rows,reportingExclusionEvents:[excluded,{...restored,transactionId:transfer.id}]}}));
  const historicalVoid={...voided,version:3};
  const history={...excluded,transactionId:voided.id};
  const d=doc({rows:{...rows,transactions:[historicalVoid,spent,transfer,earned],reportingExclusionEvents:[restored,history,excluded]},inventory:{...inventory,reportingExclusionEvents:3}});
  assert.deepEqual(d.reportingExclusions.current.find((t:{transactionId:string})=>t.transactionId===voided.id),{transactionId:voided.id,version:3,excluded:true,eligible:false});
  const historicalTransfer={...transfer,version:3};
  const t=doc({rows:{...rows,transactions:[voided,spent,historicalTransfer,earned],reportingExclusionEvents:[restored,excluded,{...excluded,transactionId:transfer.id}]},inventory:{...inventory,reportingExclusionEvents:3}});
  assert.deepEqual(t.reportingExclusions.current.find((x:{transactionId:string})=>x.transactionId===transfer.id),{transactionId:transfer.id,version:3,excluded:true,eligible:false});
});

test('split header, exact allocations and immutable history reconcile without applying report totals',()=>{
  for(const patch of [{amountPaise:'201'},{originalCategoryId:id(99)},{kind:'income'},{transactionId:id(99)}])
    assert.throws(()=>build({rows:{...rows,expenseCategorySplits:[{...header,...patch}]}}));
  for(const patch of [{categoryId:id(99)},{categoryId:income.id},{amountPaise:'76'},{transactionId:id(99)}])
    assert.throws(()=>build({rows:{...rows,expenseCategoryAllocations:[{...allocations[0],...patch},allocations[1]]}}));
  for(const patch of [{actorId:other.userId},{transactionVersion:4},{transactionVersion:8},{allocations:[]},{allocations:[{}]},{allocations:[...oldAmounts].reverse()},
    {allocations:[oldAmounts[0],oldAmounts[0]]},{allocations:[{...oldAmounts[0],amountPaise:'0'},oldAmounts[1]]},{allocations:[{...oldAmounts[0],categoryId:id(99)},oldAmounts[1]]}])
    assert.throws(()=>build({rows:{...rows,expenseCategorySplitEvents:[{...splitFirst,...patch},splitClear,splitCurrent]}}));
  assert.throws(()=>build({rows:{...rows,expenseCategorySplitEvents:[splitFirst,{...splitCurrent,transactionVersion:6},splitCurrent]}})); // changed amount or identical consecutive replacement rejected
  assert.throws(()=>build({rows:{...rows,expenseCategorySplitEvents:[splitFirst,splitClear,{...splitCurrent,allocations:oldAmounts}]}}));
  assert.throws(()=>build({rows:{...rows,expenseCategorySplitEvents:[]},inventory:{...inventory,expenseCategorySplitEvents:0}}));
  const historicalDifferent={...splitFirst,allocations:[{categoryId:category.id,amountPaise:'20'},{categoryId:archivedCategory.id,amountPaise:'80'}]};
  assert.deepEqual(doc({rows:{...rows,expenseCategorySplitEvents:[historicalDifferent,splitClear,splitCurrent]}}).expenseCategorySplits.events[0].allocations,historicalDifferent.allocations);
  const clear=doc({rows:{...rows,expenseCategorySplits:[],expenseCategoryAllocations:[],expenseCategorySplitEvents:[splitFirst,splitClear]},inventory:{...inventory,expenseCategorySplits:0,expenseCategoryAllocations:0,expenseCategorySplitEvents:2}});
  assert.deepEqual(clear.expenseCategorySplits.headers,[]);assert.deepEqual(clear.expenseCategorySplits.events,[splitFirst,splitClear].map(({workspaceId,userId,...rest})=>{void workspaceId;void userId;return rest;}));
});

test('rejects invalid dates, orphan manual records, overpayment, card overlap and non-card references',()=>{
  assert.throws(()=>build({manualAsOf:'2026-03-02'}));assert.throws(()=>build({capturedAt:'2026-02-30T00:00:00.000Z'}));
  assert.throws(()=>build({rows:{...rows,repayments:[{...repayment,debtId:id(99)}]}}));
  assert.throws(()=>build({rows:{...rows,repayments:[{...repayment,principalPaise:'10004'}]}}));
  assert.throws(()=>build({rows:{...rows,valuations:[{...valuation,holdingId:id(99)}]}}));
  assert.throws(()=>build({rows:{...rows,valuations:[{...valuation,date:'2026-03-02'}]}}));
  assert.throws(()=>build({rows:{...rows,statements:[{...statement,accountId:cash.id},otherStatement],credits:[{...credit,accountId:cash.id}]}}));
  assert.throws(()=>build({rows:{...rows,statements:[statement,{...otherStatement,periodStart:'2026-01-31'}]}}));
  assert.throws(()=>build({rows:{...rows,credits:[{...credit,amountCreditedPaise:'10004'}]}}));
  assert.throws(()=>build({rows:{...rows,credits:[{...credit,statementId:id(99)}]}}));
  assert.throws(()=>build({rows:{...rows,credits:[{...credit,creditedDate:'2026-01-30'}]}}));
  assert.throws(()=>build({rows:{...rows,credits:[{...credit,creditedDate:'2026-02-29'}]}}));
});

test('all empty included domains still require explicit inventories; deterministic sorting and immutable inputs',()=>{
  const empty={accounts:[],categories:[],transactions:[],labels:[],transactionLabels:[],monthlyBudgets:[],savingsGoals:[],plannedPayments:[],recurringReminders:[],transactionTemplates:[],savedHistoryFilters:[],categoryRules:[],reportingExclusionEvents:[],expenseCategorySplits:[],expenseCategoryAllocations:[],expenseCategorySplitEvents:[],foreignOpeningAccounts:[],foreignTransferRecords:[],debts:[],repayments:[],holdings:[],valuations:[],statements:[],credits:[]};
  const zero={...inventory,...Object.fromEntries(Object.keys(empty).map(k=>[k,0]))};
  const d=doc({rows:empty,inventory:zero});assert.deepEqual(d.inrLedger.accounts,[]);assert.deepEqual(d.foreignAccountProjections,[]);assert.deepEqual(d.manualDebt.projections,[]);
  assert.deepEqual(d.manualInvestment.holdings,[]);assert.deepEqual(d.manualCard.projections,[]);assert.equal(d.completePersonalExport,false);
  const reversed=Object.fromEntries(Object.entries(rows).map(([k,list])=>[k,Object.freeze([...list].reverse().map(r=>Object.freeze({...r})))]));
  assert.equal(build({rows:Object.freeze(reversed)}),build());
  const tooMany=Array.from({length:1001},(_,i)=>({...cash,id:id(10000+i),balanceMinor:cash.openingMinor}));
  assert.throws(()=>build({rows:{...rows,accounts:tooMany},inventory:{...inventory,accounts:1001}}));
});
