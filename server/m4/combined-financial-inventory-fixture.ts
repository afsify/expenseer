import type { Pool,PoolClient } from 'pg';
import { z } from 'zod';
import { inTransaction } from '../db.ts';
import { migrationNames } from '../migration-readiness.ts';
import { buildCombinedFinancialCandidate } from '../../shared/m4/combined-financial-candidate.ts';
import { HttpError,missing } from '../error.ts';
import { combinedCatalogMatches } from './combined-financial-catalog-fixture.ts';
import type { CatalogColumn } from './combined-financial-catalog-fixture.ts';
import { criticalIntegrityMatches,criticalIntegrityRelations } from './combined-financial-integrity-fixture.ts';
import type { ConstraintRow,TriggerRow } from './combined-financial-integrity-fixture.ts';

const scopeInput=z.strictObject({workspaceId:z.uuid().transform(v=>v.toLowerCase()),userId:z.uuid().transform(v=>v.toLowerCase())});
type Scope=z.infer<typeof scopeInput>;
const cap={accounts:1000,categories:1000,transactions:5000,labels:1000,transactionLabels:50000,monthlyBudgets:10000,savingsGoals:1000,plannedPayments:5000,recurringReminders:5000,transactionTemplates:5000,savedHistoryFilters:10,categoryRules:10,reportingExclusionEvents:20000,expenseCategorySplits:5000,expenseCategoryAllocations:40000,expenseCategorySplitEvents:20000,foreignOpeningAccounts:1000,foreignTransferRecords:1000,
  debts:100,repayments:1000,holdings:100,valuations:1000,statements:120,credits:1000} as const;
const tables={
  accounts:'public.accounts',categories:'public.categories',transactions:'public.transactions',
  foreignOpeningAccounts:'public.foreign_currency_accounts',foreignTransferRecords:'public.foreign_currency_transfer_records',
  debts:'expenseer_debt_fixture.debts',repayments:'expenseer_debt_fixture.repayments',
  holdings:'expenseer_investment_fixture.holdings',valuations:'expenseer_investment_fixture.valuations',
  statements:'expenseer_card_fixture.statements',credits:'expenseer_card_fixture.credits',
  labels:'public.labels',transactionLabels:'public.transaction_labels',monthlyBudgets:'public.monthly_budgets',savingsGoals:'public.savings_goals',
  plannedPayments:'public.planned_payments',recurringReminders:'public.recurring_reminders',transactionTemplates:'public.transaction_templates',
  savedHistoryFilters:'public.saved_history_filters',categoryRules:'public.category_rules',reportingExclusionEvents:'public.reporting_exclusion_events',
  expenseCategorySplits:'public.expense_category_splits',expenseCategoryAllocations:'public.expense_category_allocations',expenseCategorySplitEvents:'public.expense_category_split_events',
} as const;
type Inventory={workspace:number}&Record<keyof typeof tables,number>;
const supportTables=['public.workspaces','public.memberships','public.users','public.subscriptions','public.operational_admins','public.expenseer_migrations',
  'public.foreign_currency_units','public.foreign_currency_release_permits','public.foreign_currency_transfer_release_permits'] as const;
const stamp=(col:string)=>`to_char(${col} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
// Every relation, identifier and projection below is fixed source, never user SQL.
// Timestamp representation is the declared v4 millisecond convention, not a
// claim of lossless database/submillisecond recovery.
const ws='workspace_id AS "workspaceId",$2::uuid AS "userId"';
const owned='workspace_id AS "workspaceId",owner_user_id AS "userId"';
const selections={
  accounts:`SELECT a.workspace_id AS "workspaceId",$2::uuid AS "userId",a.id,a.name,a.kind,a.currency AS "currencyCode",2 AS "minorDigits",
    a.opening_paise::text AS "openingMinor",(a.opening_paise+coalesce(l.delta,0))::text AS "balanceMinor",
    ${stamp('a.archived_at')} AS "archivedAt",a.version,${stamp('a.created_at')} AS "createdAt"
    FROM public.accounts a LEFT JOIN (SELECT account_id,sum(signed_paise) AS delta FROM public.ledger_entries WHERE workspace_id=$1 GROUP BY account_id) l ON l.account_id=a.id
    WHERE a.workspace_id=$1 ORDER BY a.id LIMIT $3`,
  categories:`SELECT ${ws},id,name,kind,${stamp('archived_at')} AS "archivedAt",version
    FROM public.categories WHERE workspace_id=$1 ORDER BY id LIMIT $3`,
  transactions:`SELECT ${ws},id,kind,currency AS "currencyCode",2 AS "minorDigits",account_id AS "accountId",destination_id AS "destinationId",category_id AS "categoryId",
    amount_paise::text AS "amountMinor",${stamp('occurred_at')} AS "occurredAt",${stamp('voided_at')} AS "voidedAt",notes,version,${stamp('created_at')} AS "createdAt"
    FROM public.transactions WHERE workspace_id=$1 ORDER BY id LIMIT $3`,
  labels:`SELECT ${ws},id,name FROM public.labels WHERE workspace_id=$1 ORDER BY id LIMIT $3`,
  transactionLabels:`SELECT ${ws},transaction_id AS "transactionId",label_id AS "labelId" FROM public.transaction_labels WHERE workspace_id=$1 ORDER BY transaction_id,label_id LIMIT $3`,
  monthlyBudgets:`SELECT ${ws},category_id AS "categoryId",category_kind AS "categoryKind",month,limit_paise::text AS "limitPaise",version
    FROM public.monthly_budgets WHERE workspace_id=$1 ORDER BY month,category_id LIMIT $3`,
  savingsGoals:`SELECT ${ws},id,title,target_paise::text AS "targetPaise",saved_paise::text AS "savedPaise",target_date::text AS "targetDate",${stamp('archived_at')} AS "archivedAt",version
    FROM public.savings_goals WHERE workspace_id=$1 ORDER BY id LIMIT $3`,
  plannedPayments:`SELECT ${ws},id,title,amount_paise::text AS "amountPaise",due_date::text AS "dueDate",note,status,version
    FROM public.planned_payments WHERE workspace_id=$1 ORDER BY id LIMIT $3`,
  recurringReminders:`SELECT ${ws},id,title,amount_paise::text AS "amountPaise",note,anchor_day::integer AS "anchorDay",next_due_date::text AS "nextDueDate",
    last_completed_due_date::text AS "lastCompletedDueDate",${stamp('archived_at')} AS "archivedAt",version
    FROM public.recurring_reminders WHERE workspace_id=$1 ORDER BY id LIMIT $3`,
  transactionTemplates:`SELECT ${ws},id,title,kind,account_id AS "accountId",account_version AS "accountVersion",category_id AS "categoryId",category_version AS "categoryVersion",
    amount_paise::text AS "amountPaise",notes,${stamp('archived_at')} AS "archivedAt",version
    FROM public.transaction_templates WHERE workspace_id=$1 ORDER BY id LIMIT $3`,
  savedHistoryFilters:`SELECT workspace_id AS "workspaceId",user_id AS "userId",id,name,filters,version
    FROM public.saved_history_filters WHERE workspace_id=$1 AND user_id=$2 ORDER BY id LIMIT $3`,
  categoryRules:`SELECT ${ws},id,name,needle,kind,category_id AS "categoryId",version FROM public.category_rules WHERE workspace_id=$1 ORDER BY id LIMIT $3`,
  reportingExclusionEvents:`SELECT ${ws},transaction_id AS "transactionId",transaction_version AS "transactionVersion",actor_id AS "actorId",excluded,${stamp('changed_at')} AS "changedAt"
    FROM public.reporting_exclusion_events WHERE workspace_id=$1 AND actor_id=$2 ORDER BY transaction_id,transaction_version LIMIT $3`,
  expenseCategorySplits:`SELECT ${ws},transaction_id AS "transactionId",kind,amount_paise::text AS "amountPaise",original_category_id AS "originalCategoryId"
    FROM public.expense_category_splits WHERE workspace_id=$1 ORDER BY transaction_id LIMIT $3`,
  expenseCategoryAllocations:`SELECT ${ws},transaction_id AS "transactionId",category_id AS "categoryId",kind,amount_paise::text AS "amountPaise"
    FROM public.expense_category_allocations WHERE workspace_id=$1 ORDER BY transaction_id,category_id LIMIT $3`,
  expenseCategorySplitEvents:`SELECT ${ws},transaction_id AS "transactionId",transaction_version AS "transactionVersion",actor_id AS "actorId",allocations,${stamp('changed_at')} AS "changedAt"
    FROM public.expense_category_split_events WHERE workspace_id=$1 AND actor_id=$2 ORDER BY transaction_id,transaction_version LIMIT $3`,
  foreignOpeningAccounts:`SELECT ${owned},id,name,kind,currency_code AS "currencyCode",minor_digits AS "minorDigits",opening_minor::text AS "openingMinor",
    version,${stamp('archived_at')} AS "archivedAt",${stamp('created_at')} AS "createdAt"
    FROM public.foreign_currency_accounts WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY id LIMIT $3`,
  foreignTransferRecords:`SELECT ${owned},id,source_id AS "sourceId",target_id AS "targetId",source_currency AS "sourceCurrency",target_currency AS "targetCurrency",
    source_digits AS "sourceDigits",target_digits AS "targetDigits",debit_minor::text AS "debitMinor",credit_minor::text AS "creditMinor",
    rate_target_per_source AS "rateTargetMajorPerSourceMajor",rounded,${stamp('occurred_at')} AS "occurredAt",${stamp('recorded_at')} AS "recordedAt"
    FROM public.foreign_currency_transfer_records WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY id LIMIT $3`,
  debts:`SELECT ${owned},id,label,opening_date::text AS "openingDate",opening_principal_paise::text AS "openingPrincipalPaise"
    FROM expenseer_debt_fixture.debts WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY id LIMIT $3`,
  repayments:`SELECT ${owned},id,debt_id AS "debtId",repayment_date::text AS date,principal_paise::text AS "principalPaise",cost_paise::text AS "interestAndFeesPaise"
    FROM expenseer_debt_fixture.repayments WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY id LIMIT $3`,
  holdings:`SELECT ${owned},id,label,acquired_date::text AS "acquiredDate",historical_cost_paise::text AS "historicalCostPaise"
    FROM expenseer_investment_fixture.holdings WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY id LIMIT $3`,
  valuations:`SELECT ${owned},id,holding_id AS "holdingId",valuation_date::text AS date,recorded_value_paise::text AS "recordedValuePaise"
    FROM expenseer_investment_fixture.valuations WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY id LIMIT $3`,
  statements:`SELECT ${owned},id,account_id AS "accountId",period_start::text AS "periodStart",period_end::text AS "periodEnd",due_date::text AS "dueDate",
    billed_paise::text AS "billedAmountPaise",billed_principal_paise::text AS "billedPrincipalPaise",minimum_due_paise::text AS "minimumDueAtIssuePaise"
    FROM expenseer_card_fixture.statements WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY id LIMIT $3`,
  credits:`SELECT ${owned},id,account_id AS "accountId",statement_id AS "statementId",credited_date::text AS "creditedDate",credited_paise::text AS "amountCreditedPaise"
    FROM expenseer_card_fixture.credits WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY id LIMIT $3`,
} as const;
function unavailable():never{throw new HttpError(422,'combined_candidate_unavailable','A complete declared synthetic financial record candidate is unavailable.');}
function requireProcess(){
  if(process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REF_TYPE!=='branch'
    ||process.env.GITHUB_REF!=='refs/heads/m4-combined-financial-v4-critical-integrity-qualification'||process.env.EXPENSEER_CI_M4_COMBINED_INVENTORY!=='1'
    ||process.env.DATABASE_URL!==undefined||process.platform!=='linux'||process.getuid?.()===0)throw new Error('Disposable combined inventory qualification required.');
}
type QueryStage='identity'|'schema'|'catalog'|'critical_constraints'|'critical_triggers'|'ledger_view'|'migration_names'|'owner'|'account_permit'|'pair_permit'|'capture_time'
  | `count_${keyof typeof tables|'workspace'}` | `projection_${keyof typeof cap}`;
/** Qualification-only diagnostic. Static labels and reviewed SQLSTATE only;
 * no statement text, column value, scope ID, credentials or error message. */
async function observedQuery<T>(stage:QueryStage,run:()=>Promise<T>){
  console.error('M4_INVENTORY_QUERY stage='+stage+' phase=before code=none');
  try{
    const result=await run();
    console.error('M4_INVENTORY_QUERY stage='+stage+' phase=after code=none');
    return result;
  }catch(error){
    const rawCode=error instanceof Error&&'code' in error?error.code:undefined;
    const code=rawCode==='42703'?'42703':'unknown';
    console.error('M4_INVENTORY_QUERY stage='+stage+' phase=failure code='+code);
    throw error;
  }
}
async function requireReader(client:PoolClient,owner:Scope){
  requireProcess();const ready=await observedQuery('identity',()=>client.query(`SELECT 1 FROM pg_catalog.pg_roles
    WHERE rolname=current_user AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole
    AND current_database()='expenseer_test' AND current_user='expenseer_test' AND current_user=session_user
    AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432
    AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')
    AND current_setting('transaction_isolation')='repeatable read' AND current_setting('transaction_read_only')='on'`));
  if(ready.rowCount!==1)throw new Error('Disposable read-only repeatable snapshot required.');
  const expected=[...Object.values(tables),...supportTables];
  const relations=await observedQuery('schema',()=>client.query<{relation:string;kind:string}>(`SELECT q.relation,c.relkind AS kind FROM unnest($1::text[]) q(relation)
    JOIN pg_catalog.pg_class c ON c.oid=pg_catalog.to_regclass(q.relation)`,[expected]));
  if(relations.rows.length!==expected.length||relations.rows.some(r=>r.kind!=='r')||new Set(relations.rows.map(r=>r.relation)).size!==expected.length)unavailable();
  const view=await observedQuery('ledger_view',()=>client.query("SELECT 1 FROM pg_catalog.pg_class WHERE oid=pg_catalog.to_regclass('public.ledger_entries') AND relkind='v'"));
  if(view.rowCount!==1)unavailable();
  // Names/types/permissions only. No secret, session, idempotency or platform
  // row contents are selected. Catalog query is in the same repeatable snapshot.
  // Ordinary indexes, system/toast/temp catalogues are not logical data tables.
  const catalog=await observedQuery('catalog',()=>client.query<CatalogColumn>(`SELECT n.nspname||'.'||c.relname AS relation,c.relkind AS kind,
    a.attname AS column,pg_catalog.format_type(a.atttypid,a.atttypmod) AS "dataType",a.attnotnull AS "notNull",
    a.attgenerated AS generated,a.attidentity AS identity,
    CASE WHEN c.relkind IN ('r','p','v','m','f') AND a.attnum IS NOT NULL
      THEN pg_catalog.has_column_privilege(c.oid,a.attnum,'SELECT') ELSE false END AS selectable,
    pg_catalog.has_schema_privilege(n.oid,'USAGE') AS "schemaUsage"
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
    WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp_%'
    AND c.relkind IN ('r','p','v','m','f','S','c') LIMIT 1001`));
  if(!combinedCatalogMatches(catalog.rows,['public.workspaces',...Object.values(tables)]))unavailable();
  // Critical selected relational safeguards; no CHECK expression equivalence
  // is inferred from dependency sets. Only exact source function hashes leave
  // the database, not code text or row data.
  const {rows:criticalConstraints}=await observedQuery('critical_constraints',()=>client.query<ConstraintRow>(`SELECT n.nspname||'.'||c.relname AS relation,x.contype AS kind,
    ARRAY(SELECT a.attname::text FROM unnest(x.conkey) WITH ORDINALITY k(attnum,ord) JOIN pg_catalog.pg_attribute a ON a.attrelid=x.conrelid AND a.attnum=k.attnum ORDER BY k.ord) AS columns,
    rn.nspname||'.'||r.relname AS reference,
    ARRAY(SELECT a.attname::text FROM unnest(x.confkey) WITH ORDINALITY k(attnum,ord) JOIN pg_catalog.pg_attribute a ON a.attrelid=x.confrelid AND a.attnum=k.attnum ORDER BY k.ord) AS referenced,
    x.convalidated AS validated,x.condeferrable AS deferrable,x.condeferred AS deferred,x.connoinherit AS "noInherit",x.conislocal AS local,
    x.coninhcount::integer AS "inheritCount",x.conparentid=0 AS parentless,x.conbin IS NOT NULL AS "hasExpression",
    x.confupdtype AS "updateAction",x.confdeltype AS "deleteAction",x.confmatchtype AS "matchType"
    FROM pg_catalog.pg_constraint x JOIN pg_catalog.pg_class c ON c.oid=x.conrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    LEFT JOIN pg_catalog.pg_class r ON r.oid=x.confrelid LEFT JOIN pg_catalog.pg_namespace rn ON rn.oid=r.relnamespace
    WHERE n.nspname||'.'||c.relname=ANY($1::text[]) AND x.contype IN ('p','u','f','c') LIMIT 201`,[criticalIntegrityRelations]));
  const {rows:criticalTriggers}=await observedQuery('critical_triggers',()=>client.query<TriggerRow>(`SELECT n.nspname||'.'||c.relname AS relation,t.tgname AS name,pn.nspname||'.'||p.proname AS "functionName",
    t.tgtype::integer AS type,t.tgenabled AS enabled,t.tgdeferrable AS deferrable,t.tginitdeferred AS deferred,t.tgconstraint<>0 AS "isConstraint",
    t.tgnargs::integer AS arguments,t.tgqual IS NULL AS unconditional,cardinality(t.tgattr::smallint[])=0 AS "allColumns",
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc,'UTF8')),'hex') AS "bodySha",p.proconfig AS configuration,
    p.prosecdef AS "securityDefiner",l.lanname AS language,p.prorettype='pg_catalog.trigger'::regtype AS "returnsTrigger",
    p.pronargs::integer AS "functionArguments",p.provolatile AS volatility,
    EXISTS(SELECT 1 FROM pg_catalog.aclexplode(coalesce(p.proacl,pg_catalog.acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS "publicExecute"
    FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid=t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_catalog.pg_proc p ON p.oid=t.tgfoid JOIN pg_catalog.pg_namespace pn ON pn.oid=p.pronamespace JOIN pg_catalog.pg_language l ON l.oid=p.prolang
    WHERE NOT t.tgisinternal AND n.nspname||'.'||c.relname=ANY($1::text[]) LIMIT 101`,[criticalIntegrityRelations]));
  if(!criticalIntegrityMatches(criticalConstraints,criticalTriggers))unavailable();
  const names=(await observedQuery('migration_names',()=>client.query<{name:string}>('SELECT name FROM public.expenseer_migrations ORDER BY name'))).rows.map(r=>r.name),baseline=await migrationNames();
  if(baseline.length!==12||JSON.stringify(baseline)!==JSON.stringify(names))unavailable();
  const {rows}=await observedQuery('owner',()=>client.query(`SELECT w.id AS "workspaceId",m.user_id AS "userId",w.name,w.currency AS "currencyCode",w.locale,w.time_zone AS "timeZone",
    ${stamp('w.created_at')} AS "createdAt",m.show_archived_accounts AS "showArchivedAccounts"
    FROM public.workspaces w JOIN public.memberships m ON m.workspace_id=w.id
    JOIN public.users u ON u.id=m.user_id AND u.verified_at IS NOT NULL
    JOIN public.subscriptions s ON s.workspace_id=w.id AND s.plan_code='free' AND s.status='active'
    WHERE w.id=$1 AND m.user_id=$2 AND m.role='owner' AND right(u.email,13)='@example.test'
    AND NOT EXISTS(SELECT 1 FROM public.operational_admins a WHERE a.user_id=m.user_id)`,[owner.workspaceId,owner.userId]));
  if(rows.length!==1)missing('Combined inventory fixture');
  return rows[0] as unknown;
}
async function measuredCount(client:PoolClient,sql:string,workspaceId:string,stage:keyof typeof tables|'workspace'){
  const {rows}=await observedQuery(`count_${stage}`,()=>client.query<{count:string}>(sql,[workspaceId]));
  if(rows.length!==1||! /^(0|[1-9][0-9]{0,15})(?![\s\S])/.test(rows[0].count))unavailable();
  const n=Number(rows[0].count);if(!Number.isSafeInteger(n))unavailable();return n;
}
async function measuredInventory(client:PoolClient,owner:Scope){
  const workspace=await measuredCount(client,'SELECT count(*)::text AS count FROM public.workspaces WHERE id=$1',owner.workspaceId,'workspace');
  const counts={} as Record<keyof typeof tables,number>;
  for(const key of Object.keys(tables) as (keyof typeof tables)[]){
    counts[key]=await measuredCount(client,`SELECT count(*)::text AS count FROM ${tables[key]} WHERE workspace_id=$1`,owner.workspaceId,key);
  }
  return {workspace,...counts} satisfies Inventory;
}
/** Only a disposable CI read-only transaction. Counts are from actual tables;
 * workspace totals are independent of owner-row filters. No mutation, new
 * grants, runtime route or combined writer admission. */
export async function probeCombinedInventoryInSnapshot(client:PoolClient,raw:unknown){
  const owner=scopeInput.parse(raw);await requireReader(client,owner);return measuredInventory(client,owner);
}
export async function readCombinedCandidateInSnapshot(client:PoolClient,raw:unknown){
  const owner=scopeInput.parse(raw),workspace=await requireReader(client,owner),inventory=await measuredInventory(client,owner);
  // No omitted data may silently become zero or be serialized as a complete file.
  if(inventory.workspace!==1)unavailable();
  for(const key of Object.keys(tables) as (keyof typeof tables)[]){
    if(!(key in cap)&&inventory[key]!==0)unavailable();
  }
  if(inventory.foreignOpeningAccounts||inventory.foreignTransferRecords){
    const permit=await observedQuery('account_permit',()=>client.query("SELECT 1 FROM public.foreign_currency_release_permits WHERE workspace_id=$1 AND owner_user_id=$2 AND export_contract='personal-currency-v2'",[owner.workspaceId,owner.userId]));
    if(permit.rowCount!==1)unavailable();
    if(inventory.foreignTransferRecords){
      const pairPermit=await observedQuery('pair_permit',()=>client.query("SELECT 1 FROM public.foreign_currency_transfer_release_permits WHERE workspace_id=$1 AND owner_user_id=$2 AND export_contract='personal-currency-v3' AND account_export_contract='personal-currency-v2'",[owner.workspaceId,owner.userId]));
      if(pairPermit.rowCount!==1)unavailable();
    }
  }
  const rows={} as Record<keyof typeof cap,unknown[]>;
  for(const key of Object.keys(cap) as (keyof typeof cap)[]){
    if(inventory[key]>cap[key])unavailable();
    const result=await observedQuery(`projection_${key}`,()=>client.query(selections[key],[owner.workspaceId,owner.userId,cap[key]+1]));
    if(result.rows.length!==inventory[key])unavailable();rows[key]=result.rows;
  }
  const time=await observedQuery('capture_time',()=>client.query<{capturedAt:string;manualAsOf:string}>(`SELECT ${stamp('transaction_timestamp()')} AS "capturedAt",
    (transaction_timestamp() AT TIME ZONE 'UTC')::date::text AS "manualAsOf"`));
  if(time.rows.length!==1)unavailable();
  try{return buildCombinedFinancialCandidate(owner,{scope:owner,workspace,...time.rows[0],syntheticOnly:true,sameSnapshotConfirmed:true,inventoryMeasured:true,inventory,rows});}
  catch{unavailable();}
}
export function readCombinedCandidate(pool:Pool,raw:unknown){
  requireProcess();return inTransaction(pool,client=>readCombinedCandidateInSnapshot(client,raw),true);
}
