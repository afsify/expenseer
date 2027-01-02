/** Critical disposable logical integrity only, not a proof of restored CHECK
 * expression equivalence. CHECK inventory uses exact dependency column sets
 * and validation status; same-column expression replacement is NOT certified.
 * FK/PK/UNIQUE ordered columns, reference targets/actions and trigger flags
 * are checked. Trigger function body SHA256 is exact audited migration text,
 * not a normalized parser representation. No private row data is selected. */
type ConstraintSpec={kind:'p'|'u'|'f'|'c';columns:string;reference?:string;referenced?:string};
const pk=(columns:string):ConstraintSpec=>({kind:'p',columns});
const unique=(columns:string):ConstraintSpec=>({kind:'u',columns});
const fk=(columns:string,reference:string,referenced:string):ConstraintSpec=>({kind:'f',columns,reference,referenced});
const check=(columns:string):ConstraintSpec=>({kind:'c',columns});
const constraints:Record<string,ConstraintSpec[]>={
  'public.foreign_currency_units':[pk('code'),unique('code minor_digits'),check('code minor_digits')],
  'public.foreign_currency_release_permits':[pk('workspace_id'),unique('workspace_id owner_user_id export_contract'),check('export_contract'),fk('workspace_id owner_user_id','public.memberships','workspace_id user_id')],
  'public.foreign_currency_accounts':[pk('workspace_id id'),unique('workspace_id owner_user_id id currency_code minor_digits'),check('name'),check('kind'),check('opening_minor'),check('version'),
    fk('workspace_id owner_user_id export_contract','public.foreign_currency_release_permits','workspace_id owner_user_id export_contract'),fk('currency_code minor_digits','public.foreign_currency_units','code minor_digits')],
  'public.foreign_currency_transfer_release_permits':[pk('workspace_id'),unique('workspace_id owner_user_id export_contract'),check('account_export_contract'),check('export_contract'),
    fk('workspace_id owner_user_id account_export_contract','public.foreign_currency_release_permits','workspace_id owner_user_id export_contract')],
  'public.foreign_currency_transfer_records':[pk('workspace_id id'),check('export_contract'),check('source_digits'),check('target_digits'),check('debit_minor'),check('credit_minor'),check('rate_target_per_source'),
    check('source_id target_id source_currency target_currency'),check('occurred_at recorded_at'),check('credit_minor source_factor debit_minor rate_target_per_source target_factor'),
    check('rounded credit_minor source_factor debit_minor rate_target_per_source target_factor'),
    fk('workspace_id owner_user_id export_contract','public.foreign_currency_transfer_release_permits','workspace_id owner_user_id export_contract'),
    fk('workspace_id owner_user_id source_id source_currency source_digits','public.foreign_currency_accounts','workspace_id owner_user_id id currency_code minor_digits'),
    fk('workspace_id owner_user_id target_id target_currency target_digits','public.foreign_currency_accounts','workspace_id owner_user_id id currency_code minor_digits')],
  'public.expense_category_splits':[pk('workspace_id transaction_id'),check('kind'),check('amount_paise'),fk('workspace_id transaction_id kind amount_paise original_category_id','public.transactions','workspace_id id kind amount_paise category_id')],
  'public.expense_category_allocations':[pk('workspace_id transaction_id category_id'),check('kind'),check('amount_paise'),
    fk('workspace_id transaction_id','public.expense_category_splits','workspace_id transaction_id'),fk('workspace_id category_id kind','public.categories','workspace_id id kind')],
  'public.expense_category_split_events':[pk('workspace_id transaction_id transaction_version'),check('transaction_version'),check('allocations'),
    fk('workspace_id actor_id','public.memberships','workspace_id user_id'),fk('workspace_id transaction_id','public.transactions','workspace_id id')],
  'expenseer_debt_fixture.debts':[pk('workspace_id id'),unique('workspace_id owner_user_id id'),check('label'),check('opening_date'),check('opening_principal_paise'),fk('workspace_id owner_user_id','public.memberships','workspace_id user_id')],
  'expenseer_debt_fixture.repayments':[pk('workspace_id id'),check('repayment_date'),check('principal_paise'),check('cost_paise'),check('principal_paise cost_paise'),
    fk('workspace_id owner_user_id debt_id','expenseer_debt_fixture.debts','workspace_id owner_user_id id')],
  'expenseer_investment_fixture.holdings':[pk('workspace_id id'),unique('workspace_id owner_user_id id'),check('label'),check('acquired_date'),check('historical_cost_paise'),fk('workspace_id owner_user_id','public.memberships','workspace_id user_id')],
  'expenseer_investment_fixture.valuations':[pk('workspace_id id'),unique('workspace_id holding_id valuation_date'),check('valuation_date'),check('recorded_value_paise'),fk('workspace_id owner_user_id holding_id','expenseer_investment_fixture.holdings','workspace_id owner_user_id id')],
  'expenseer_card_fixture.statements':[pk('workspace_id id'),unique('workspace_id owner_user_id account_id id'),check('account_kind'),check('currency'),check('period_start'),
    check('period_start period_end'),check('period_end due_date'),check('billed_paise'),check('billed_principal_paise billed_paise'),check('minimum_due_paise billed_paise'),
    fk('workspace_id owner_user_id','public.memberships','workspace_id user_id'),fk('workspace_id account_id account_kind currency','public.accounts','workspace_id id kind currency')],
  'expenseer_card_fixture.credits':[pk('workspace_id id'),check('credited_date'),check('credited_paise'),fk('workspace_id owner_user_id account_id statement_id','expenseer_card_fixture.statements','workspace_id owner_user_id account_id id')],
};
export const criticalIntegrityRelations=Object.keys(constraints);
export type ConstraintRow={relation:string;kind:string;columns:string[];reference:string|null;referenced:string[];validated:boolean;deferrable:boolean;deferred:boolean;
  noInherit:boolean;local:boolean;inheritCount:number;parentless:boolean;hasExpression:boolean;updateAction:string;deleteAction:string;matchType:string};
type TriggerSpec={relation:string;name:string;functionName:string;type:number;deferred:boolean};
const trigger=(relation:string,name:string,functionName:string,type:number,deferred=false):TriggerSpec=>({relation,name,functionName,type,deferred});
const immutable=(relation:string,prefix:string,functionName:string)=>[trigger(relation,prefix+'_immutable',functionName,27),trigger(relation,prefix+'_no_truncate',functionName,34)];
const triggers:TriggerSpec[]=[
  trigger('public.foreign_currency_transfer_records','reject_foreign_currency_transfer_update_delete','public.reject_foreign_currency_transfer_mutation',27),
  trigger('public.foreign_currency_transfer_records','reject_foreign_currency_transfer_truncate','public.reject_foreign_currency_transfer_mutation',34),
  ...immutable('expenseer_debt_fixture.debts','debt','expenseer_debt_fixture.reject_mutation'),
  ...immutable('expenseer_debt_fixture.repayments','repayment','expenseer_debt_fixture.reject_mutation'),
  ...immutable('expenseer_investment_fixture.holdings','holding','expenseer_investment_fixture.reject_mutation'),
  ...immutable('expenseer_investment_fixture.valuations','valuation','expenseer_investment_fixture.reject_mutation'),
  ...immutable('expenseer_card_fixture.statements','statement','expenseer_card_fixture.reject_mutation'),
  ...immutable('expenseer_card_fixture.credits','credit','expenseer_card_fixture.reject_mutation'),
  trigger('public.expense_category_allocations','expense_category_allocation_guard','public.guard_expense_category_allocation',31),
  trigger('public.expense_category_splits','expense_category_split_total_header','public.check_expense_category_split_total',21,true),
  trigger('public.expense_category_allocations','expense_category_split_total_allocations','public.check_expense_category_split_total',29,true),
  trigger('public.expense_category_allocations','expense_category_allocation_no_truncate','public.deny_expense_split_truncate',34),
  trigger('public.expense_category_splits','expense_category_split_no_truncate','public.deny_expense_split_truncate',34),
  trigger('public.expense_category_split_events','expense_category_split_events_no_truncate','public.deny_expense_split_truncate',34),
];
const functions:Record<string,{sha:string;config:boolean}>={
  'public.reject_foreign_currency_transfer_mutation':{sha:'2730a53a8603489dd8eef2ea6a61f0643cbd963f56166eb8c8a3d555cd707349',config:false},
  'expenseer_debt_fixture.reject_mutation':{sha:'5daa5ed37d9536a0ecc8bf4f0ad6fac6228111152693df50705791a00433b864',config:false},
  'expenseer_investment_fixture.reject_mutation':{sha:'31c4b98802d2734fdae448a5b822a363ce9595dffe11d4b37f26c037204697e2',config:false},
  'expenseer_card_fixture.reject_mutation':{sha:'712b9dc2791199b12097fe132a55466661b5f9f15d86410035ac336909d0eeaa',config:false},
  'public.guard_expense_category_allocation':{sha:'b5886b9d156ebcc8a93b34b8f5c1cf3d48bd8454b24af855911f1cdd15fc1467',config:true},
  'public.check_expense_category_split_total':{sha:'29fc6965c69c8951f5346437706dfa68120630f6091b5c08e8cb12670c500f6b',config:true},
  'public.deny_expense_split_truncate':{sha:'ea9dd5cc4b1ac3a92b300a7741346e4ccbf576466a9ed4c11086ceb575cfe38f',config:true}
};
export type TriggerRow={relation:string;name:string;functionName:string;type:number;enabled:string;deferrable:boolean;deferred:boolean;isConstraint:boolean;
  arguments:number;unconditional:boolean;allColumns:boolean;bodySha:string;configuration:string[]|null;securityDefiner:boolean;language:string;
  returnsTrigger:boolean;functionArguments:number;volatility:string;publicExecute:boolean};
function key(relation:string,kind:string,columns:string[],reference:string|null,referenced:string[]){
  return JSON.stringify([relation,kind,kind==='c'?[...columns].sort():columns,reference,referenced]);
}
export function criticalIntegrityMatches(rows:readonly ConstraintRow[],triggerRows:readonly TriggerRow[]){
  const counts=new Map<string,number>();
  for(const [relation,specs] of Object.entries(constraints))for(const s of specs){
    const k=key(relation,s.kind,s.columns.split(' '),s.reference??null,s.referenced?.split(' ')??[]);
    counts.set(k,(counts.get(k)??0)+1);
  }
  for(const row of rows){
    if(!row.validated||row.deferrable||row.deferred||(row.kind==='c'&&row.noInherit)||!row.local||row.inheritCount!==0||!row.parentless
      ||row.hasExpression!==(row.kind==='c')||(row.kind==='f'&&(row.updateAction!=='a'||row.deleteAction!=='a'||row.matchType!=='s')))return false;
    const k=key(row.relation,row.kind,row.columns,row.reference,row.referenced),left=counts.get(k)??0;
    if(left<1)return false;counts.set(k,left-1);
  }
  if([...counts.values()].some(n=>n!==0)||triggerRows.length!==triggers.length)return false;
  const triggerMap=new Map(triggers.map(t=>[t.relation+'.'+t.name,t]));
  for(const row of triggerRows){
    const k=row.relation+'.'+row.name,t=triggerMap.get(k),fn=functions[row.functionName];
    if(!t||!fn||row.functionName!==t.functionName||row.type!==t.type||row.enabled!=='O'||row.deferrable!==t.deferred||row.deferred!==t.deferred
      ||row.isConstraint!==t.deferred||row.arguments!==0||!row.unconditional||!row.allColumns||row.bodySha!==fn.sha
      ||JSON.stringify(row.configuration)!==JSON.stringify(fn.config?['search_path=pg_catalog']:null)||row.securityDefiner||row.language!=='plpgsql'
      ||!row.returnsTrigger||row.functionArguments!==0||row.volatility!=='v'||row.publicExecute)return false;
    triggerMap.delete(k);
  }
  return triggerMap.size===0;
}
