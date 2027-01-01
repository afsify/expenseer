import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { parseRupees, rupeeInput, validLedgerDate } from '../../shared/money.ts';
import { MAX_MANUAL_CARD_STATEMENTS, MAX_MANUAL_CARD_CREDITS, summarizeManualCardStatements } from '../../shared/m4/manual-card-statements.ts';
import { inTransaction } from '../db.ts';
import { check, conflict, HttpError, missing } from '../error.ts';
import type { Scope } from '../model.ts';
import { requireNoManualDebtFixture, requireNoManualInvestmentFixture, requireNoForeignCurrencyRecords } from './currency-export-guard.ts';

const id=z.uuid().transform(value=>value.toLowerCase());
const date=z.string().length(10).refine(value=>validLedgerDate(value+'T00:00:00Z'));
const amount=z.string().max(17).refine(value=>{try{return !value.startsWith('-')&&parseRupees(value)>=0n;}catch{return false;}});
const scopeInput=z.strictObject({workspaceId:id,userId:id});
const statementInput=z.strictObject({id,accountId:id,periodStart:date,periodEnd:date,dueDate:date,billedAmount:amount,billedPrincipal:amount.nullable(),minimumDueAtIssue:amount.nullable()});
const creditInput=z.strictObject({id,accountId:id,statementId:id,creditedDate:date,amountCredited:amount});
export const manualCardStatementBody=statementInput.omit({id:true}).extend({confirm:z.literal(true)});
export const manualCardCreditBody=creditInput.omit({id:true}).extend({confirm:z.literal(true)});
type Statement={id:string;accountId:string;periodStart:string;periodEnd:string;dueDate:string;billedAmountPaise:string;billedPrincipalPaise:string|null;minimumDueAtIssuePaise:string|null};
type Credit={id:string;accountId:string;statementId:string;creditedDate:string;amountCreditedPaise:string};
const statementFields='id,account_id AS "accountId",period_start::text AS "periodStart",period_end::text AS "periodEnd",due_date::text AS "dueDate",billed_paise::text AS "billedAmountPaise",billed_principal_paise::text AS "billedPrincipalPaise",minimum_due_paise::text AS "minimumDueAtIssuePaise"';
const creditFields='id,account_id AS "accountId",statement_id AS "statementId",credited_date::text AS "creditedDate",credited_paise::text AS "amountCreditedPaise"';
function unavailable():never{throw new HttpError(422,'card_fixture_unavailable','A complete manual card statement fixture snapshot is unavailable.');}
function requireProcess(){
  if(process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REF_TYPE!=='branch'
    ||!['refs/heads/m4-manual-card-statement-storage-qualification','refs/heads/m4-manual-card-statement-api-qualification','refs/heads/m4-manual-card-statement-ui-qualification'].includes(process.env.GITHUB_REF??'')
    ||(['refs/heads/m4-manual-card-statement-api-qualification','refs/heads/m4-manual-card-statement-ui-qualification'].includes(process.env.GITHUB_REF??'')&&process.env.EXPENSEER_CI_M4_CARD_API!=='1')
    ||(process.env.GITHUB_REF==='refs/heads/m4-manual-card-statement-ui-qualification'&&process.env.EXPENSEER_CI_M4_CARD_UI!=='1')
    ||process.env.EXPENSEER_CI_M4_CARD_FIXTURE!=='1'||process.platform!=='linux'||process.getuid?.()===0)throw new Error('Manual card fixture unavailable.');
}
async function requireDatabase(client:PoolClient){
  const identity=await client.query(`SELECT 1 WHERE current_database()='expenseer_test' AND current_user='expenseer_test'
    AND session_user=current_user AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432
    AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')
    AND EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=current_user AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole)`);
  if(identity.rowCount!==1)throw new Error('Manual card fixture unavailable.');
}

async function snapshot(client:PoolClient,scope:Scope){
  await requireNoManualDebtFixture(client,scope.workspaceId);
  await requireNoManualInvestmentFixture(client,scope.workspaceId);
  await requireNoForeignCurrencyRecords(client,scope.workspaceId);
  const statements=(await client.query<Statement>(`SELECT ${statementFields} FROM expenseer_card_fixture.statements
    WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY account_id,period_start,id LIMIT $3`,[scope.workspaceId,scope.userId,MAX_MANUAL_CARD_STATEMENTS+1])).rows;
  const credits=(await client.query<Credit>(`SELECT ${creditFields} FROM expenseer_card_fixture.credits
    WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY account_id,statement_id,credited_date,id LIMIT $3`,[scope.workspaceId,scope.userId,MAX_MANUAL_CARD_CREDITS+1])).rows;
  const counts=(await client.query<{statements:string;credits:string}>(`SELECT
    (SELECT count(*) FROM expenseer_card_fixture.statements WHERE workspace_id=$1)::text AS statements,
    (SELECT count(*) FROM expenseer_card_fixture.credits WHERE workspace_id=$1)::text AS credits`,[scope.workspaceId])).rows;
  if(statements.length>MAX_MANUAL_CARD_STATEMENTS||credits.length>MAX_MANUAL_CARD_CREDITS||counts.length!==1
    ||counts[0].statements!==String(statements.length)||counts[0].credits!==String(credits.length))unavailable();
  const known=new Map(statements.map(s=>[s.id,s]));
  if(known.size!==statements.length||new Set(credits.map(c=>c.id)).size!==credits.length
    ||credits.some(c=>known.get(c.statementId)?.accountId!==c.accountId))unavailable();
  try{
    const projections=[...new Set(statements.map(s=>s.accountId))].map(accountId=>{
      const billed=statements.filter(s=>s.accountId===accountId),applied=credits.filter(c=>c.accountId===accountId);
      const asOf=[...billed.map(s=>s.periodEnd),...applied.map(c=>c.creditedDate)].reduce((a,b)=>a>b?a:b);
      return summarizeManualCardStatements(scope,{account:{...scope,accountId,kind:'credit_card',currency:'INR'},asOf,
        statements:billed.map(s=>({...scope,id:s.id,accountId,periodStart:s.periodStart,periodEnd:s.periodEnd,dueDate:s.dueDate,
          billedAmount:rupeeInput(s.billedAmountPaise),billedPrincipal:s.billedPrincipalPaise===null?null:rupeeInput(s.billedPrincipalPaise),
          minimumDueAtIssue:s.minimumDueAtIssuePaise===null?null:rupeeInput(s.minimumDueAtIssuePaise)})),
        credits:applied.map(c=>({...scope,id:c.id,accountId,statementId:c.statementId,creditedDate:c.creditedDate,amountCredited:rupeeInput(c.amountCreditedPaise)}))});
    });
    const document={format:'manual-card-statement-fixture-v1',fixtureOnly:true,completePersonalExport:false,currencyCode:'INR',minorDigits:2,statements,credits,projections};
    const body=JSON.stringify(document,null,2)+'\n';
    if(Buffer.byteLength(body,'utf8')>2*1024*1024)unavailable();
    return {document,body};
  }catch{unavailable();}
}
/** Strict disposable fixture only. Shared workspace mutation lock coordinates
 * standalone domains; service checks complete bounded artifact before commit.
 * Neither statement nor credit writes create ordinary transactions. */
export function manualCardFixture(pool:Pool){
  requireProcess();
  async function scoped<T>(raw:Scope,readOnly:boolean,run:(client:PoolClient,scope:Scope)=>Promise<T>){
    requireProcess();const scope=check(scopeInput,raw);
    return inTransaction(pool,async client=>{
      await requireDatabase(client);
      if(!readOnly)await client.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:workspace-mutation:v1:' || ($1::uuid)::text,0))",[scope.workspaceId]);
      const owner=await client.query(`SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id AND u.verified_at IS NOT NULL
        JOIN public.subscriptions s ON s.workspace_id=m.workspace_id AND s.plan_code='free' AND s.status='active'
        WHERE m.workspace_id=$1 AND m.user_id=$2 AND m.role='owner' AND right(u.email,13)='@example.test'
        AND NOT EXISTS(SELECT 1 FROM public.operational_admins a WHERE a.user_id=m.user_id)`
        +(readOnly?'':' FOR SHARE OF m,u,s'),[scope.workspaceId,scope.userId]);
      if(owner.rowCount!==1)missing('Manual card fixture');
      const schema=await client.query("SELECT 1 WHERE pg_catalog.to_regclass('expenseer_card_fixture.statements') IS NOT NULL AND pg_catalog.to_regclass('expenseer_card_fixture.credits') IS NOT NULL");
      if(schema.rowCount!==1)missing('Manual card fixture');
      return run(client,scope);
    },readOnly);
  }

  return {
    async status(raw:Scope){
      try{return await scoped(raw,true,async(client,scope)=>{
        try{
          await requireNoManualDebtFixture(client,scope.workspaceId);
          await requireNoManualInvestmentFixture(client,scope.workspaceId);
          await requireNoForeignCurrencyRecords(client,scope.workspaceId);
        }catch(error){if(error instanceof HttpError&&['debt_export_required','investment_export_required','currency_export_required'].includes(error.code))
          return {available:false,hasRecords:false,legacyUnavailable:true};throw error;}
        const {rows}=await client.query<{records:boolean}>(`SELECT EXISTS(SELECT 1 FROM expenseer_card_fixture.statements WHERE workspace_id=$1)
          OR EXISTS(SELECT 1 FROM expenseer_card_fixture.credits WHERE workspace_id=$1) AS records`,[scope.workspaceId]);
        if(rows.length!==1||typeof rows[0].records!=='boolean')unavailable();
        return {available:true,hasRecords:rows[0].records,legacyUnavailable:rows[0].records};
      });}catch(error){if(error instanceof HttpError&&error.status===404)return null;throw error;}
    },
    overview(raw:Scope){return scoped(raw,true,async(client,scope)=>(await snapshot(client,scope)).document);},
    create(raw:Scope,input:unknown){
      const item=check(statementInput,input);
      const billed=parseRupees(item.billedAmount).toString(),principal=item.billedPrincipal===null?null:parseRupees(item.billedPrincipal).toString(),minimum=item.minimumDueAtIssue===null?null:parseRupees(item.minimumDueAtIssue).toString();
      return scoped(raw,false,async(client,scope)=>{
        const before=await snapshot(client,scope),prior=before.document.statements.find(s=>s.id===item.id);
        if(prior){
          if(prior.accountId!==item.accountId||prior.periodStart!==item.periodStart||prior.periodEnd!==item.periodEnd||prior.dueDate!==item.dueDate
            ||prior.billedAmountPaise!==billed||prior.billedPrincipalPaise!==principal||prior.minimumDueAtIssuePaise!==minimum)conflict('idempotency_mismatch','Statement key already belongs to a different record.');
          return prior;
        }
        const owned=await client.query("SELECT 1 FROM public.accounts WHERE workspace_id=$1 AND id=$2 AND kind='credit_card' AND currency='INR' AND archived_at IS NULL FOR SHARE",[scope.workspaceId,item.accountId]);
        if(owned.rowCount!==1)missing('Card account');
        if(item.periodEnd<item.periodStart||item.dueDate<item.periodEnd||principal!==null&&BigInt(principal)>BigInt(billed)||minimum!==null&&BigInt(minimum)>BigInt(billed))throw new HttpError(400,'invalid_input','Invalid statement dates or amounts.');
        if(before.document.statements.some(s=>s.accountId===item.accountId&&s.periodStart<=item.periodEnd&&item.periodStart<=s.periodEnd))conflict('card_statement_overlap','Statement period overlaps an existing statement.');
        if(before.document.statements.length>=MAX_MANUAL_CARD_STATEMENTS)unavailable();
        const {rows:[created]}=await client.query<Statement>(`INSERT INTO expenseer_card_fixture.statements(workspace_id,owner_user_id,account_id,id,period_start,period_end,due_date,billed_paise,billed_principal_paise,minimum_due_paise)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING ${statementFields}`,[scope.workspaceId,scope.userId,item.accountId,item.id,item.periodStart,item.periodEnd,item.dueDate,billed,principal,minimum]);
        await snapshot(client,scope);return created;
      });
    },
    recordCredit(raw:Scope,input:unknown){
      const item=check(creditInput,input),value=parseRupees(item.amountCredited).toString();
      return scoped(raw,false,async(client,scope)=>{
        const before=await snapshot(client,scope),statement=before.document.statements.find(s=>s.id===item.statementId&&s.accountId===item.accountId);
        if(!statement)missing('Manual card fixture');
        const prior=before.document.credits.find(c=>c.id===item.id);
        if(prior){
          if(prior.statementId!==item.statementId||prior.accountId!==item.accountId||prior.creditedDate!==item.creditedDate||prior.amountCreditedPaise!==value)conflict('idempotency_mismatch','Credit key already belongs to a different record.');
          return prior;
        }
        if(item.creditedDate<statement.periodEnd||BigInt(value)===0n)throw new HttpError(400,'invalid_input','Invalid credit amount or date.');
        const recorded=before.document.credits.filter(c=>c.statementId===item.statementId).reduce((a,c)=>a+BigInt(c.amountCreditedPaise),0n);
        if(recorded+BigInt(value)>BigInt(statement.billedAmountPaise))conflict('card_credit_exceeds_billed','Recorded credits exceed billed amount.');
        if(before.document.credits.length>=MAX_MANUAL_CARD_CREDITS)unavailable();
        const {rows:[created]}=await client.query<Credit>(`INSERT INTO expenseer_card_fixture.credits(workspace_id,owner_user_id,account_id,statement_id,id,credited_date,credited_paise)
          VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING ${creditFields}`,[scope.workspaceId,scope.userId,item.accountId,item.statementId,item.id,item.creditedDate,value]);
        await snapshot(client,scope);return created;
      });
    },
    exportJson(raw:Scope){return scoped(raw,true,async(client,scope)=>(await snapshot(client,scope)).body);},
  };
}
