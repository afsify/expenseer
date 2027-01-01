import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import { formatQuoteAmount, parseQuoteAmount, previewManualFx } from '../../shared/m4/manual-fx.ts';
import { validLedgerDate } from '../../shared/money.ts';
import { inTransaction } from '../db.ts';
import { check, conflict, HttpError, missing } from '../error.ts';
import type { Scope } from '../model.ts';
import { identifier } from '../validation.ts';
import { readCurrencyBaseSnapshot } from './personal-currency-export.ts';

export const personalCurrencyV3Contract = 'personal-currency-v3';
const contract = personalCurrencyV3Contract;
const maxPairs = 1000;
const maxBytes = 32 * 1024 * 1024;
const scopeInput = z.strictObject({ workspaceId: identifier, userId: identifier });
const rowId = identifier.transform(value => value.toLowerCase());
const requestInput = z.strictObject({
  id: rowId, sourceId: rowId, targetId: rowId,
  sourceAmount: z.string().max(22), confirmedTargetAmount: z.string().max(22),
  rateTargetMajorPerSourceMajor: z.string().max(22),
  occurredAt: z.string().refine(validLedgerDate).transform(value => new Date(value).toISOString()),
});
export const foreignCurrencyTransferBody = requestInput.omit({ id: true });
export const foreignCurrencyQuoteBody = requestInput.pick({ sourceId: true, targetId: true, sourceAmount: true, rateTargetMajorPerSourceMajor: true });
const currency = z.enum(['AED','EUR','GBP','JPY','KWD','USD']);
const precision = { AED:2, EUR:2, GBP:2, JPY:0, KWD:3, USD:2 } as const;
const digits = z.union([z.literal(0),z.literal(2),z.literal(3)]);
const positive = z.string().regex(/^[1-9][0-9]{0,15}(?![\s\S])/).pipe(z.string().refine(value => BigInt(value)<=9000000000000000n));
const negative = z.string().regex(/^-[1-9][0-9]{0,15}(?![\s\S])/).pipe(z.string().refine(value => BigInt(value)>=-9000000000000000n));
const transferRow = z.strictObject({
  id:rowId, sourceId:rowId, targetId:rowId, sourceCurrency:currency, targetCurrency:currency,
  sourceDigits:digits, targetDigits:digits, debitMinor:negative, creditMinor:positive,
  rateTargetMajorPerSourceMajor:z.string().max(22), rounded:z.boolean(),
  occurredAt:z.iso.datetime({precision:3}), recordedAt:z.iso.datetime({precision:3}),
});
type Transfer = z.infer<typeof transferRow>;
type Unit = { id:string; currencyCode:z.infer<typeof currency>; minorDigits:z.infer<typeof digits>; archivedAt:Date|null };
const fields = `id,source_id AS "sourceId",target_id AS "targetId",source_currency AS "sourceCurrency",
  target_currency AS "targetCurrency",source_digits AS "sourceDigits",target_digits AS "targetDigits",
  debit_minor::text AS "debitMinor",credit_minor::text AS "creditMinor",rate_target_per_source AS "rateTargetMajorPerSourceMajor",rounded,
  to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "occurredAt",
  to_char(recorded_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "recordedAt"`;

function unavailable(): never {
  throw new HttpError(422,'currency_v3_export_unavailable','A complete currency version 3 export is unavailable. No partial file was generated.');
}
function parseRecord(value:unknown): Transfer {
  const parsed=transferRow.safeParse(value);
  if(!parsed.success) unavailable();
  const row=parsed.data;
  if(row.sourceId===row.targetId || row.sourceCurrency===row.targetCurrency ||
      precision[row.sourceCurrency]!==row.sourceDigits || precision[row.targetCurrency]!==row.targetDigits) unavailable();
  try {
    const quote=previewManualFx({sourceAmount:formatQuoteAmount(-BigInt(row.debitMinor),row.sourceDigits),
      sourceDigits:row.sourceDigits,targetDigits:row.targetDigits,rateTargetMajorPerSourceMajor:row.rateTargetMajorPerSourceMajor});
    if(quote.targetMinor!==row.creditMinor || quote.rounded!==row.rounded) unavailable();
  } catch { unavailable(); }
  return row;
}

/** Both release contracts, authenticated owner and reviewed prospective schema
 * must exist. Nothing grants permits or enables this service at startup. */
export async function requireTransferOwner(client:PoolClient,scope:Scope,readOnly:boolean) {
  const schema=await client.query<{present:boolean}>(`SELECT pg_catalog.to_regclass('public.foreign_currency_transfer_records') IS NOT NULL
    AND pg_catalog.to_regclass('public.foreign_currency_transfer_release_permits') IS NOT NULL AS present`);
  if(schema.rows.length!==1||schema.rows[0].present!==true) missing('Foreign transfer record');
  const owner=await client.query(`SELECT 1 FROM public.memberships m
    JOIN public.users u ON u.id=m.user_id AND u.verified_at IS NOT NULL
    JOIN public.subscriptions s ON s.workspace_id=m.workspace_id AND s.plan_code='free' AND s.status='active'
    JOIN public.foreign_currency_release_permits a ON a.workspace_id=m.workspace_id AND a.owner_user_id=m.user_id
    JOIN public.foreign_currency_transfer_release_permits p ON p.workspace_id=m.workspace_id AND p.owner_user_id=m.user_id
      AND p.account_export_contract=a.export_contract
    WHERE m.workspace_id=$1 AND m.user_id=$2 AND m.role='owner' AND a.export_contract='personal-currency-v2' AND p.export_contract=$3
    AND NOT EXISTS(SELECT 1 FROM public.operational_admins adm WHERE adm.user_id=m.user_id)`
      +(readOnly?'':' FOR SHARE OF m,u,s,a,p'),[scope.workspaceId,scope.userId,contract]);
  if(owner.rowCount!==1) missing('Foreign transfer record');
}

async function v3Snapshot(client:PoolClient,scope:Scope) {
  let base:Awaited<ReturnType<typeof readCurrencyBaseSnapshot>>;
  try { base=await readCurrencyBaseSnapshot(client,scope); }
  catch (error) { if(error instanceof HttpError&&error.code==='currency_export_unavailable') unavailable(); throw error; }
  const {rows}=await client.query(`SELECT ${fields} FROM public.foreign_currency_transfer_records
    WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY occurred_at,id LIMIT $3`,[scope.workspaceId,scope.userId,maxPairs+1]);
  if(rows.length>maxPairs) unavailable();
  const pairs=rows.map(parseRecord);
  const count=await client.query<{count:string}>(`SELECT count(*)::text AS count FROM public.foreign_currency_transfer_records
    WHERE workspace_id=$1`,[scope.workspaceId]);
  if(count.rows.length!==1||count.rows[0].count!==String(pairs.length)||new Set(pairs.map(row=>row.id)).size!==pairs.length) unavailable();
  const accounts=new Map(base.foreignOpeningAccounts.map(row=>[row.id,row]));
  const deltas=new Map(base.foreignOpeningAccounts.map(row=>[row.id,0n]));
  for(const row of pairs) {
    const source=accounts.get(row.sourceId),target=accounts.get(row.targetId);
    if(!source||!target||source.currencyCode!==row.sourceCurrency||source.minorDigits!==row.sourceDigits
      ||target.currencyCode!==row.targetCurrency||target.minorDigits!==row.targetDigits) unavailable();
    deltas.set(source.id,deltas.get(source.id)!+BigInt(row.debitMinor));
    deltas.set(target.id,deltas.get(target.id)!+BigInt(row.creditMinor));
  }
  // Explicit per-account denomination; no combined foreign/INR balance or implied bank balance.
  const projections=base.foreignOpeningAccounts.map(row=>{
    const delta=deltas.get(row.id)!;
    return {accountId:row.id,currencyCode:row.currencyCode,minorDigits:row.minorDigits,
      openingMinor:row.openingMinor,transferDeltaMinor:delta.toString(),projectedMinor:(BigInt(row.openingMinor)+delta).toString()};
  });
  const document={format:contract,inrLedger:base.inrLedger,foreignOpeningAccounts:base.foreignOpeningAccounts,
    foreignTransferRecords:pairs,foreignAccountProjections:projections};
  const body=JSON.stringify(document,null,2)+'\n';
  if(Buffer.byteLength(body,'utf8')>maxBytes) unavailable();
  return {document,body};
}

/** Called by coordinated account admission inside its own locked transaction. */
export async function requireCompleteCurrencyV3Snapshot(client:PoolClient,scope:Scope):Promise<void> {
  await v3Snapshot(client,scope);
}

/** Prospective accounting records, NOT payment, settlement or bank transfers.
 * No app/runtime/HTTP caller. Explicit v3 release config plus owner permit only. */
export function foreignCurrencyTransferRecords(pool:Pool,
  release:Readonly<{enabled?:boolean;exportContract?:string}>={}) {
  async function scoped<T>(raw:Scope,readOnly:boolean,execute:(client:PoolClient,scope:Scope)=>Promise<T>) {
    if(release.enabled!==true||release.exportContract!==contract) missing('Foreign transfer record');
    const scope=check(scopeInput,raw);
    return inTransaction(pool,async client=>{
      if(!readOnly) await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await requireTransferOwner(client,scope,readOnly);
      return execute(client,scope);
    },readOnly);
  }
  return {
    async available(raw:Scope): Promise<boolean> {
      try { return await scoped(raw,true,async()=>true); }
      catch(error) { if(error instanceof HttpError&&error.status===404) return false; throw error; }
    },
    quote(raw:Scope,input:unknown) {
      return scoped(raw,true,async(client,scope)=>{
        const item=check(foreignCurrencyQuoteBody,input);
        if(item.sourceId===item.targetId) throw new HttpError(400,'invalid_input','Choose two different foreign accounts.');
        const {rows}=await client.query<Unit>(`SELECT id,currency_code AS "currencyCode",minor_digits AS "minorDigits",archived_at AS "archivedAt"
          FROM public.foreign_currency_accounts WHERE workspace_id=$1 AND owner_user_id=$2
          AND id=ANY($3::uuid[]) ORDER BY id`,[scope.workspaceId,scope.userId,[item.sourceId,item.targetId]]);
        const source=rows.find(row=>row.id===item.sourceId),target=rows.find(row=>row.id===item.targetId);
        if(!source||!target) missing('Foreign currency account');
        if(source.currencyCode===target.currencyCode) throw new HttpError(400,'currency_mismatch','Choose accounts with different currency codes.');
        if(source.archivedAt||target.archivedAt) conflict('archived_account','Choose two active foreign accounts.');
        try {
          const preview=previewManualFx({sourceAmount:item.sourceAmount,sourceDigits:source.minorDigits,targetDigits:target.minorDigits,
            rateTargetMajorPerSourceMajor:item.rateTargetMajorPerSourceMajor});
          if(BigInt(preview.sourceMinor)<=0n||BigInt(preview.targetMinor)<=0n) throw new RangeError();
          return {...preview,sourceId:source.id,targetId:target.id,sourceCurrency:source.currencyCode,targetCurrency:target.currencyCode,
            previewOnly:true as const};
        } catch { throw new HttpError(400,'invalid_fx_quote','Enter a positive source amount and a valid manual exchange rate.'); }
      });
    },
    record(raw:Scope,input:unknown) {
      return scoped(raw,false,async(client,scope)=>{
        const item=check(requestInput,input);
        // Same lock order as account creation and ordinary ledger commands.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:workspace-mutation:v1:' || ($1::uuid)::text, 0))",[scope.workspaceId]);
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:foreign-currency-account:v1:' || ($1::uuid)::text, 0))",[scope.workspaceId]);
        const ids=[scope.workspaceId,scope.userId,item.id];
        const {rows:[stored]}=await client.query(`SELECT ${fields} FROM public.foreign_currency_transfer_records
          WHERE workspace_id=$1 AND owner_user_id=$2 AND id=$3`,ids);
        const prior=stored?parseRecord(stored):undefined;
        if(prior&&(prior.sourceId!==item.sourceId||prior.targetId!==item.targetId)) conflict('idempotency_mismatch','This record key already belongs to another transfer.');
        if(item.sourceId===item.targetId) throw new HttpError(400,'invalid_input','Choose two different foreign accounts.');
        const {rows}=await client.query<Unit>(`SELECT id,currency_code AS "currencyCode",minor_digits AS "minorDigits",archived_at AS "archivedAt"
          FROM public.foreign_currency_accounts WHERE workspace_id=$1 AND owner_user_id=$2
          AND id=ANY($3::uuid[]) ORDER BY id FOR SHARE`,[scope.workspaceId,scope.userId,[item.sourceId,item.targetId]]);
        const source=rows.find(row=>row.id===item.sourceId),target=rows.find(row=>row.id===item.targetId);
        if(!source||!target) missing('Foreign currency account');
        if(source.currencyCode===target.currencyCode) throw new HttpError(400,'currency_mismatch','Choose accounts with different currency codes.');
        let debitMinor:string,creditMinor:string,rounded:boolean;
        try {
          const quote=previewManualFx({sourceAmount:item.sourceAmount,sourceDigits:source.minorDigits,targetDigits:target.minorDigits,
            rateTargetMajorPerSourceMajor:item.rateTargetMajorPerSourceMajor});
          if(BigInt(quote.sourceMinor)<=0n||BigInt(quote.targetMinor)<=0n||
            parseQuoteAmount(item.confirmedTargetAmount,target.minorDigits).toString()!==quote.targetMinor) throw new RangeError();
          debitMinor=(-BigInt(quote.sourceMinor)).toString();creditMinor=quote.targetMinor;rounded=quote.rounded;
        } catch { throw new HttpError(400,'invalid_fx_quote','Enter a manual rate and confirm exact positive source and target amounts.'); }
        const expected:Omit<Transfer,'recordedAt'>={id:item.id,sourceId:source.id,targetId:target.id,sourceCurrency:source.currencyCode,
          targetCurrency:target.currencyCode,sourceDigits:source.minorDigits,targetDigits:target.minorDigits,debitMinor,creditMinor,
          rateTargetMajorPerSourceMajor:item.rateTargetMajorPerSourceMajor,rounded,occurredAt:item.occurredAt};
        if(prior) {
          if((Object.keys(expected) as (keyof typeof expected)[]).some(key=>prior[key]!==expected[key])) {
            conflict('idempotency_mismatch','This record key already belongs to another transfer.');
          }
          return prior;
        }
        if(source.archivedAt||target.archivedAt) conflict('archived_account','Choose two active foreign accounts.');
        const count=await client.query<{count:string}>(`SELECT count(*)::text AS count FROM public.foreign_currency_transfer_records
          WHERE workspace_id=$1 AND owner_user_id=$2`,ids.slice(0,2));
        if(count.rows.length!==1||BigInt(count.rows[0].count)>=BigInt(maxPairs)) throw new HttpError(422,'transfer_bound_exceeded','The foreign transfer record limit was reached.');
        const {rows:[inserted]}=await client.query(`INSERT INTO public.foreign_currency_transfer_records
          (workspace_id,owner_user_id,id,source_id,target_id,source_currency,target_currency,source_digits,target_digits,debit_minor,credit_minor,
            rate_target_per_source,rounded,occurred_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING ${fields}`,
          [...ids,source.id,target.id,source.currencyCode,target.currencyCode,source.minorDigits,target.minorDigits,debitMinor,creditMinor,
            item.rateTargetMajorPerSourceMajor,rounded,item.occurredAt]);
        const record=parseRecord(inserted);
        await v3Snapshot(client,scope); // complete bounded export, including candidate, before commit
        return record;
      });
    },
    read(raw:Scope,id:unknown) {
      return scoped(raw,true,async(client,scope)=>{
        const key=check(rowId,id);
        const {rows:[row]}=await client.query(`SELECT ${fields} FROM public.foreign_currency_transfer_records
          WHERE workspace_id=$1 AND owner_user_id=$2 AND id=$3`,[scope.workspaceId,scope.userId,key]);
        return parseRecord(row??missing('Foreign transfer record'));
      });
    },
    overview(raw:Scope) {
      return scoped(raw,true,async(client,scope)=>{
        const {document}=await v3Snapshot(client,scope);
        return {items:document.foreignTransferRecords,projections:document.foreignAccountProjections};
      });
    },
    exportJson(raw:Scope) {
      return scoped(raw,true,async(client,scope)=>(await v3Snapshot(client,scope)).body);
    },
  };
}
