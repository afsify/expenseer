import type { Pool } from 'pg';
import { z } from 'zod';
import { inTransaction } from '../../server/db.ts';
import { requireCompleteCurrencyV3Snapshot } from '../../server/m4/foreign-currency-transfers.ts';
import { previewManualFx } from '../../shared/m4/manual-fx.ts';

const uuid=z.uuid();
const request=z.strictObject({workspaceId:uuid,key:uuid,sourceId:uuid,targetId:uuid,
 sourceAmount:z.literal('1.23'),targetAmount:z.literal('185'),rate:z.literal('150'),audience:z.literal('pair-fixture-v1')});
const proofShape=z.string().regex(/^[0-9a-f-]{72}$/);
const record=z.strictObject({id:uuid,sourceId:uuid,targetId:uuid,sourceCurrency:z.literal('USD'),targetCurrency:z.literal('JPY'),
 sourceDigits:z.literal(2),targetDigits:z.literal(0),debitMinor:z.literal('-123'),creditMinor:z.literal('185'),
 rateTargetMajorPerSourceMajor:z.literal('150'),rounded:z.literal(true),occurredAt:z.literal('2026-01-01T00:00:00.000Z'),
 recordedAt:z.iso.datetime({precision:3})});
const result=z.strictObject({replayed:z.boolean(),workspaceId:uuid,userId:uuid,record});
/** Disposable fixed sample only. Exact existing V3 admission and finalization
 * share the transaction. A compromised trusted writer can intentionally bypass
 * the application check. No product integration or production clearance. */
export function createFixedFixturePair(pool:Pool,opaque:unknown,input:unknown){
  if(process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REF_TYPE!=='branch'
    ||process.env.GITHUB_REF!=='refs/heads/m4-sealed-pair-writer-qualification'||process.env.EXPENSEER_CI_PAIR_WRITER!=='1'
    ||process.env.DATABASE_URL!==undefined||process.platform!=='linux'||process.getuid?.()===0)throw new Error('Disposable pair fixture required');
  const item=request.parse(input),proof=proofShape.parse(opaque);
  const quote=previewManualFx({sourceAmount:item.sourceAmount,sourceDigits:2,targetDigits:0,rateTargetMajorPerSourceMajor:item.rate});
  if(quote.sourceMinor!=='123'||quote.targetMinor!==item.targetAmount||quote.rounded!==true)throw new Error('Fixture quote mismatch');
  return inTransaction(pool,async client=>{
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await client.query('SET LOCAL search_path=pg_catalog,public');
    const identity=await client.query(`SELECT 1 FROM pg_roles WHERE rolname=current_user AND current_user='expenseer_fx_writer_test'
      AND current_user=session_user AND current_database()='expenseer_test' AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432
      AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication
      AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid)
      AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')`);
    if(identity.rowCount!==1)throw new Error('Disposable writer identity required');
    const prepared=await client.query<{result:unknown}>('SELECT expenseer_pair_fixture.begin_pair($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result',
      [proof,item.workspaceId,item.key,item.sourceId,item.targetId,item.sourceAmount,item.targetAmount,item.rate,item.audience]);
    if(prepared.rowCount!==1)throw new Error('Fixture candidate unavailable');
    const sealed=result.parse(prepared.rows[0].result),receipt=sealed.record;
    if(sealed.workspaceId!==item.workspaceId||receipt.id!==item.key||receipt.sourceId!==item.sourceId||receipt.targetId!==item.targetId)
      throw new Error('Fixture receipt mismatch');
    if(sealed.replayed)return receipt;
    await requireCompleteCurrencyV3Snapshot(client,{workspaceId:sealed.workspaceId,userId:sealed.userId});
    const finalized=await client.query<{result:unknown}>('SELECT expenseer_pair_fixture.finalize_pair($1) AS result',[item.key]);
    if(finalized.rowCount!==1)throw new Error('Fixture finalization unavailable');
    const confirmed=record.parse(finalized.rows[0].result);
    if(JSON.stringify(confirmed)!==JSON.stringify(receipt))throw new Error('Fixture receipt mismatch');
    return confirmed;
  });
}
