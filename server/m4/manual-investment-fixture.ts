import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { parseRupees, rupeeInput, validLedgerDate } from '../../shared/money.ts';
import { MAX_MANUAL_HOLDINGS, MAX_MANUAL_VALUATIONS, summarizeManualInvestments } from '../../shared/m4/manual-investments.ts';
import { inTransaction } from '../db.ts';
import { check, conflict, HttpError, missing } from '../error.ts';
import type { Scope } from '../model.ts';
import { requireNoManualDebtFixture, requireNoForeignCurrencyRecords, requireNoManualCardFixture } from './currency-export-guard.ts';

const id=z.uuid().transform(value=>value.toLowerCase());
const date=z.string().length(10).refine(value=>validLedgerDate(value+'T00:00:00Z'));
const amount=z.string().max(17).refine(value=>{try{return !value.startsWith('-')&&parseRupees(value)>=0n;}catch{return false;}});
const scopeInput=z.strictObject({workspaceId:id,userId:id});
const holdingInput=z.strictObject({id,label:z.string().trim().min(1).max(80).refine(value=>[...value].every(c=>c.codePointAt(0)!>=32&&c.codePointAt(0)!==127)),acquiredDate:date,historicalCost:amount});
const valuationInput=z.strictObject({id,holdingId:id,date,recordedValue:amount});
export const manualInvestmentHoldingBody=holdingInput.omit({id:true}).extend({confirm:z.literal(true)});
export const manualInvestmentValuationBody=valuationInput.omit({id:true}).extend({confirm:z.literal(true)});
export const manualInvestmentAsOfQuery=z.strictObject({asOf:date});
type Holding={id:string;label:string;acquiredDate:string;historicalCostPaise:string};
type Valuation={id:string;holdingId:string;date:string;recordedValuePaise:string};
const holdingFields='id,label,acquired_date::text AS "acquiredDate",historical_cost_paise::text AS "historicalCostPaise"';
const valuationFields='id,holding_id AS "holdingId",valuation_date::text AS date,recorded_value_paise::text AS "recordedValuePaise"';
function unavailable():never{throw new HttpError(422,'investment_fixture_unavailable','A complete manual investment fixture snapshot is unavailable.');}
function requireProcess(){
  if(process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REF_TYPE!=='branch'
    ||!['refs/heads/m4-manual-investment-storage-qualification','refs/heads/m4-manual-investment-api-qualification','refs/heads/m4-manual-investment-ui-qualification','refs/heads/m4-manual-card-statement-storage-qualification'].includes(process.env.GITHUB_REF??'')
    ||process.env.EXPENSEER_CI_M4_INVESTMENT_FIXTURE!=='1'
    ||(process.env.GITHUB_REF==='refs/heads/m4-manual-card-statement-storage-qualification'&&process.env.EXPENSEER_CI_M4_CARD_FIXTURE!=='1')
    ||process.platform!=='linux'||process.getuid?.()===0)throw new Error('Manual investment fixture unavailable.');
}
async function requireDatabase(client:PoolClient){
  const identity=await client.query(`SELECT 1 WHERE current_database()='expenseer_test' AND current_user='expenseer_test'
    AND session_user=current_user AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432
    AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')
    AND EXISTS(SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=current_user AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole)`);
  if(identity.rowCount!==1)throw new Error('Manual investment fixture unavailable.');
}
function project(scope:Scope,holdings:Holding[],valuations:Valuation[],asOf:string){
  const eligible=holdings.filter(h=>h.acquiredDate<=asOf);
  try{return summarizeManualInvestments(scope,{asOf,holdings:eligible.map(h=>({...scope,id:h.id,acquiredDate:h.acquiredDate,historicalCost:rupeeInput(h.historicalCostPaise)})),
    valuations:valuations.filter(v=>v.date<=asOf).map(v=>({...scope,id:v.id,holdingId:v.holdingId,date:v.date,recordedValue:rupeeInput(v.recordedValuePaise)}))});}
  catch{unavailable();}
}
async function snapshot(client:PoolClient,scope:Scope){
  await requireNoManualDebtFixture(client,scope.workspaceId);
  await requireNoManualCardFixture(client,scope.workspaceId);
  await requireNoForeignCurrencyRecords(client,scope.workspaceId);
  const holdings=(await client.query<Holding>(`SELECT ${holdingFields} FROM expenseer_investment_fixture.holdings
    WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY id LIMIT $3`,[scope.workspaceId,scope.userId,MAX_MANUAL_HOLDINGS+1])).rows;
  const valuations=(await client.query<Valuation>(`SELECT ${valuationFields} FROM expenseer_investment_fixture.valuations
    WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY holding_id,valuation_date,id LIMIT $3`,[scope.workspaceId,scope.userId,MAX_MANUAL_VALUATIONS+1])).rows;
  const counts=(await client.query<{holdings:string;valuations:string}>(`SELECT
    (SELECT count(*) FROM expenseer_investment_fixture.holdings WHERE workspace_id=$1)::text AS holdings,
    (SELECT count(*) FROM expenseer_investment_fixture.valuations WHERE workspace_id=$1)::text AS valuations`,[scope.workspaceId])).rows;
  if(holdings.length>MAX_MANUAL_HOLDINGS||valuations.length>MAX_MANUAL_VALUATIONS||counts.length!==1||counts[0].holdings!==String(holdings.length)
    ||counts[0].valuations!==String(valuations.length))unavailable();
  const known=new Map(holdings.map(h=>[h.id,h]));
  if(known.size!==holdings.length||new Set(valuations.map(v=>v.id)).size!==valuations.length||valuations.some(v=>!known.has(v.holdingId)||v.date<known.get(v.holdingId)!.acquiredDate))unavailable();
  // Full artifact retains all dated values. Latest observed date is explicit,
  // not time of market data, and null if there are no recorded holdings.
  const latestDate=[...holdings.map(h=>h.acquiredDate),...valuations.map(v=>v.date)].reduce<string|null>((a,b)=>a===null||b>a?b:a,null);
  const latestRecordedSnapshot=latestDate===null?null:project(scope,holdings,valuations,latestDate);
  const document={format:'manual-investment-fixture-v1',fixtureOnly:true,currencyCode:'INR',minorDigits:2,holdings,valuations,latestRecordedSnapshot};
  const body=JSON.stringify(document,null,2)+'\n';
  if(Buffer.byteLength(body,'utf8')>2*1024*1024)unavailable();
  return {document,body};
}
/** Disposable fixture only. No ordinary schema or HTTP access, portfolio trades, live
 * valuation feed, ledger posting or combined net-worth claim. Only the explicit
 * synthetic rehearsal HTTP route may access these records. Writes share
 * the workspace lock with FX and the debt fixture; mixed standalone domains
 * are rejected before any record is admitted or complete artifact generated. */
export function manualInvestmentFixture(pool:Pool){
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
      if(owner.rowCount!==1)missing('Manual investment fixture');
      const schema=await client.query("SELECT 1 WHERE pg_catalog.to_regclass('expenseer_investment_fixture.holdings') IS NOT NULL AND pg_catalog.to_regclass('expenseer_investment_fixture.valuations') IS NOT NULL");
      if(schema.rowCount!==1)missing('Manual investment fixture');
      return run(client,scope);
    },readOnly);
  }
  return {
    async status(raw:Scope){
      try{return await scoped(raw,true,async(client,scope)=>{
        try{
          await requireNoManualDebtFixture(client,scope.workspaceId);
          await requireNoManualCardFixture(client,scope.workspaceId);
          await requireNoForeignCurrencyRecords(client,scope.workspaceId);
        }catch(error){if(error instanceof HttpError&&['debt_export_required','currency_export_required','card_export_required'].includes(error.code))
          return {available:false,hasRecords:false,legacyUnavailable:true};throw error;}
        const {rows}=await client.query<{records:boolean}>(`SELECT EXISTS(SELECT 1 FROM expenseer_investment_fixture.holdings WHERE workspace_id=$1)
          OR EXISTS(SELECT 1 FROM expenseer_investment_fixture.valuations WHERE workspace_id=$1) AS records`,[scope.workspaceId]);
        if(rows.length!==1||typeof rows[0].records!=='boolean')unavailable();
        return {available:true,hasRecords:rows[0].records,legacyUnavailable:rows[0].records};
      });}catch(error){if(error instanceof HttpError&&error.status===404)return null;throw error;}
    },
    overview(raw:Scope){return scoped(raw,true,async(client,scope)=>(await snapshot(client,scope)).document);},
    create(raw:Scope,input:unknown){
      const item=check(holdingInput,input),cost=parseRupees(item.historicalCost).toString();
      return scoped(raw,false,async(client,scope)=>{
        const before=await snapshot(client,scope),prior=before.document.holdings.find(h=>h.id===item.id);
        if(prior){
          if(prior.label!==item.label||prior.acquiredDate!==item.acquiredDate||prior.historicalCostPaise!==cost)conflict('idempotency_mismatch','Holding key already belongs to a different record.');
          return prior;
        }
        if(before.document.holdings.length>=MAX_MANUAL_HOLDINGS)unavailable();
        const {rows:[created]}=await client.query<Holding>(`INSERT INTO expenseer_investment_fixture.holdings(workspace_id,owner_user_id,id,label,acquired_date,historical_cost_paise)
          VALUES($1,$2,$3,$4,$5,$6) RETURNING ${holdingFields}`,[scope.workspaceId,scope.userId,item.id,item.label,item.acquiredDate,cost]);
        await snapshot(client,scope);return created;
      });
    },
    recordValue(raw:Scope,input:unknown){
      const item=check(valuationInput,input),value=parseRupees(item.recordedValue).toString();
      return scoped(raw,false,async(client,scope)=>{
        const before=await snapshot(client,scope),holding=before.document.holdings.find(h=>h.id===item.holdingId);
        if(!holding)missing('Manual investment fixture');
        if(item.date<holding.acquiredDate)throw new HttpError(400,'invalid_input','Valuation date precedes the holding record.');
        const prior=before.document.valuations.find(v=>v.id===item.id);
        if(prior){
          if(prior.holdingId!==item.holdingId||prior.date!==item.date||prior.recordedValuePaise!==value)conflict('idempotency_mismatch','Valuation key already belongs to a different record.');
          return prior;
        }
        if(before.document.valuations.some(v=>v.holdingId===item.holdingId&&v.date===item.date))conflict('valuation_date_exists','A manual valuation already exists for this holding and date.');
        if(before.document.valuations.length>=MAX_MANUAL_VALUATIONS)unavailable();
        const {rows:[created]}=await client.query<Valuation>(`INSERT INTO expenseer_investment_fixture.valuations(workspace_id,owner_user_id,holding_id,id,valuation_date,recorded_value_paise)
          VALUES($1,$2,$3,$4,$5,$6) RETURNING ${valuationFields}`,[scope.workspaceId,scope.userId,item.holdingId,item.id,item.date,value]);
        await snapshot(client,scope);return created;
      });
    },
    asOf(raw:Scope,value:unknown){
      const asOf=check(date,value);
      return scoped(raw,true,async(client,scope)=>{
        const {document}=await snapshot(client,scope);
        return project(scope,document.holdings,document.valuations,asOf);
      });
    },
    exportJson(raw:Scope){return scoped(raw,true,async(client,scope)=>(await snapshot(client,scope)).body);},
  };
}
