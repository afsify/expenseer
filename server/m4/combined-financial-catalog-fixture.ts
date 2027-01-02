/** Disposable qualification catalogue only. Audited from migrations 001–012,
 * migrator bookkeeping, manual fixture DDL and staged FX 013/014. No runtime
 * release authority. Platform/security rows are NOT personal export data.
 * This validates logical relations/columns/types/nullability/generated flags,
 * not constraints/indexes/functions/ACL equivalence, physical backup or restore.
 * Column partition: record (represented data), scope (verified reference, never
 * bulk identity export), fixed (constrained discriminator or derived value),
 * support (authorization/readiness only), private (not read/exported), view
 * (reproducible projection, not additional records). */
type Group='record'|'scope'|'fixed'|'support'|'private'|'view';
type Relation={kind:'r'|'v';financial:boolean;columns:Partial<Record<Group,string>>;required?:string};
const relations:Record<string,Relation>={
  'public.users':{kind:'r',financial:false,columns:{support:'id:u email:t verified_at:z?',private:'name:t password_hash:t created_at:z'},required:'id email verified_at'},
  'public.plans':{kind:'r',financial:false,columns:{support:'code:t name:t'},required:''},
  'public.workspaces':{kind:'r',financial:true,columns:{scope:'id:u',record:'name:t currency:c3 locale:t time_zone:t created_at:z'}},
  'public.memberships':{kind:'r',financial:false,columns:{scope:'workspace_id:u user_id:u',support:'role:t',record:'show_archived_accounts:b'},required:'workspace_id user_id role show_archived_accounts'},
  'public.subscriptions':{kind:'r',financial:false,columns:{scope:'workspace_id:u',support:'plan_code:t status:t',private:'started_at:z'},required:'workspace_id plan_code status'},
  'public.operational_admins':{kind:'r',financial:false,columns:{support:'user_id:u',private:'granted_at:z'},required:'user_id'},
  'public.sessions':{kind:'r',financial:false,columns:{private:'token_hash:c64 user_id:u csrf_token:c64 expires_at:z created_at:z'},required:''},
  'public.local_auth_tokens':{kind:'r',financial:false,columns:{private:'token_hash:c64 user_id:u purpose:t expires_at:z'},required:''},
  'public.idempotency_keys':{kind:'r',financial:false,columns:{private:'workspace_id:u user_id:u operation:t key:u request_hash:c64 response:j? created_at:z'},required:''},
  'public.expenseer_migrations':{kind:'r',financial:false,columns:{support:'name:t checksum:c64 applied_at:z'},required:'name'},
  'public.accounts':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'id:u name:t kind:t currency:c3 opening_paise:l archived_at:z? version:i created_at:z'}},
  'public.categories':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'id:u name:t kind:t archived_at:z? version:i'}},
  'public.transactions':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'id:u kind:t account_id:u destination_id:u? category_id:u? currency:c3 amount_paise:l occurred_at:m notes:t voided_at:z? version:i created_at:z'}},
  'public.ledger_entries':{kind:'v',financial:false,columns:{view:'workspace_id:u? transaction_id:u? account_id:u? signed_paise:l?'},required:'workspace_id account_id signed_paise'},
  'public.labels':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'id:u name:t'}},
  'public.transaction_labels':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'transaction_id:u label_id:u'}},
  'public.monthly_budgets':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'category_id:u category_kind:t month:t limit_paise:l version:i'}},
  'public.savings_goals':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'id:u title:t target_paise:l saved_paise:l target_date:d? archived_at:z? version:i'}},
  'public.planned_payments':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'id:u title:t amount_paise:l due_date:d note:t status:t version:i'}},
  'public.recurring_reminders':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'id:u title:t amount_paise:l note:t anchor_day:s next_due_date:d last_completed_due_date:d? archived_at:z? version:i'}},
  'public.transaction_templates':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'id:u title:t kind:t account_id:u account_version:i category_id:u category_version:i amount_paise:l notes:t archived_at:z? version:i'}},
  'public.saved_history_filters':{kind:'r',financial:true,columns:{scope:'workspace_id:u user_id:u',record:'id:u name:t filters:j version:i'}},
  'public.category_rules':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'id:u name:t needle:t kind:t category_id:u version:i'}},
  'public.reporting_exclusion_events':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'transaction_id:u transaction_version:i actor_id:u excluded:b changed_at:z'}},
  'public.expense_category_splits':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'transaction_id:u kind:t amount_paise:l original_category_id:u'}},
  'public.expense_category_allocations':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'transaction_id:u category_id:u kind:t amount_paise:l'}},
  'public.expense_category_split_events':{kind:'r',financial:true,columns:{scope:'workspace_id:u',record:'transaction_id:u transaction_version:i actor_id:u allocations:j changed_at:z'}},
  'public.foreign_currency_units':{kind:'r',financial:false,columns:{support:'code:t minor_digits:s'},required:''},
  'public.foreign_currency_release_permits':{kind:'r',financial:false,columns:{scope:'workspace_id:u owner_user_id:u',support:'export_contract:t'},required:'workspace_id owner_user_id export_contract'},
  'public.foreign_currency_transfer_release_permits':{kind:'r',financial:false,columns:{scope:'workspace_id:u owner_user_id:u',support:'account_export_contract:t export_contract:t'},required:'workspace_id owner_user_id account_export_contract export_contract'},
  'public.foreign_currency_accounts':{kind:'r',financial:true,columns:{scope:'workspace_id:u owner_user_id:u',record:'id:u name:t kind:t currency_code:t minor_digits:s opening_minor:l archived_at:z? version:i created_at:z',fixed:'export_contract:t'}},
  'public.foreign_currency_transfer_records':{kind:'r',financial:true,columns:{scope:'workspace_id:u owner_user_id:u',record:'id:u source_id:u target_id:u source_currency:t target_currency:t source_digits:s target_digits:s debit_minor:l credit_minor:l rate_target_per_source:t rounded:b occurred_at:m recorded_at:m',fixed:'export_contract:t source_factor:s?* target_factor:s?*'}},
  'public.foreign_currency_transfer_legs':{kind:'v',financial:false,columns:{view:'workspace_id:u? owner_user_id:u? transfer_id:u? account_id:u? currency_code:t? minor_digits:s? signed_minor:l?'},required:''},
  'expenseer_debt_fixture.debts':{kind:'r',financial:true,columns:{scope:'workspace_id:u owner_user_id:u',record:'id:u label:t opening_date:d opening_principal_paise:l'}},
  'expenseer_debt_fixture.repayments':{kind:'r',financial:true,columns:{scope:'workspace_id:u owner_user_id:u',record:'debt_id:u id:u repayment_date:d principal_paise:l cost_paise:l'}},
  'expenseer_investment_fixture.holdings':{kind:'r',financial:true,columns:{scope:'workspace_id:u owner_user_id:u',record:'id:u label:t acquired_date:d historical_cost_paise:l'}},
  'expenseer_investment_fixture.valuations':{kind:'r',financial:true,columns:{scope:'workspace_id:u owner_user_id:u',record:'holding_id:u id:u valuation_date:d recorded_value_paise:l'}},
  'expenseer_card_fixture.statements':{kind:'r',financial:true,columns:{scope:'workspace_id:u owner_user_id:u',record:'account_id:u id:u period_start:d period_end:d due_date:d billed_paise:l billed_principal_paise:l? minimum_due_paise:l?',fixed:'account_kind:t currency:c3'}},
  'expenseer_card_fixture.credits':{kind:'r',financial:true,columns:{scope:'workspace_id:u owner_user_id:u',record:'account_id:u statement_id:u id:u credited_date:d credited_paise:l'}},
};
const types:Record<string,string>={u:'uuid',t:'text',b:'boolean',i:'integer',s:'smallint',l:'bigint',d:'date',z:'timestamp with time zone',m:'timestamp(3) with time zone',c3:'character(3)',c64:'character(64)',j:'jsonb'};
export type CatalogColumn={relation:string;kind:string;column:string|null;dataType:string|null;notNull:boolean|null;generated:string|null;identity:string|null;selectable:boolean;schemaUsage:boolean};
const fields=(value:string)=>value.split(' ').filter(Boolean);
/** Static policy is matched against live pg_catalog rows, never actual private
 * row contents. Unknown relation/type/column or missing permission returns
 * false without diagnostic names or data. Column privileges are checked only
 * for actual requisite projections and support reads, not secret columns. */
export function combinedCatalogMatches(rows:readonly CatalogColumn[],financialRelations:readonly string[]){
  const expectedFinancial=Object.entries(relations).filter(([,r])=>r.financial).map(([name])=>name).sort();
  if(JSON.stringify([...financialRelations].sort())!==JSON.stringify(expectedFinancial))return false;
  const expected=new Map<string,{kind:string;dataType:string;notNull:boolean;generated:string;selectRequired:boolean}>();
  for(const [relation,policy] of Object.entries(relations)){
    const explicit=policy.required===undefined?undefined:new Set(fields(policy.required));
    const columns=new Set<string>();
    for(const [group,descriptor] of Object.entries(policy.columns)){
      for(const field of fields(descriptor)){
        const [column,typed]=field.split(':');
        const generated=typed.endsWith('*')?'s':'',notNull=!typed.includes('?'),dataType=types[typed.replace(/[?*]/g,'')];
        if(!dataType||columns.has(column))return false;columns.add(column);
        const selectRequired=explicit?explicit.has(column):group==='scope'||group==='record';
        expected.set(relation+'.'+column,{kind:policy.kind,dataType,notNull,generated,selectRequired});
      }
    }
    if(explicit&&[...explicit].some(c=>!columns.has(c)))return false;
  }
  if(rows.length!==expected.size)return false;
  for(const row of rows){
    const key=row.relation+'.'+row.column,entry=expected.get(key);
    if(!entry||row.kind!==entry.kind||row.dataType!==entry.dataType||row.notNull!==entry.notNull||row.generated!==entry.generated||row.identity!==''
      ||(entry.selectRequired&&(!row.selectable||!row.schemaUsage)))return false;
    expected.delete(key);
  }
  return expected.size===0;
}
