import type { Pool } from 'pg';
import { z } from 'zod';
import { inTransaction } from '../../server/db.ts';
import { requireCompleteCurrencySnapshot } from '../../server/m4/personal-currency-export.ts';
import { requireCompleteCurrencyV3Snapshot } from '../../server/m4/foreign-currency-transfers.ts';

const uuid=z.uuid();
const request=z.strictObject({workspaceId:uuid,key:uuid,name:z.string().regex(/^fixture-[a-z0-9-]{1,63}$/),
 currency:z.enum(['AED','EUR','GBP','USD','JPY','KWD']),contract:z.enum(['personal-currency-v2','personal-currency-v3']),
 audience:z.literal('zero-account-fixture-v1')});
const proofShape=z.string().regex(/^[0-9a-f-]{72}$/);
const account=z.strictObject({id:uuid,name:z.string(),kind:z.literal('savings'),currencyCode:z.enum(['AED','EUR','GBP','USD','JPY','KWD']),
 minorDigits:z.number().int().min(0).max(3),openingMinor:z.literal('0'),archivedAt:z.null(),version:z.literal(1),createdAt:z.iso.datetime({precision:3})});
const result=z.strictObject({replayed:z.boolean(),workspaceId:uuid,userId:uuid,contract:z.enum(['personal-currency-v2','personal-currency-v3']),account});
/** Trusted disposable writer. This adapter owns the SAME physical DB client
 * and transaction from sealed candidate through exact existing V2/V3 export
 * admission to finalization. An adversary with its dedicated DB credentials
 * could deliberately call finalize directly: production release still HOLD.
 * No product route, actual auth, amount, transfer or real data. */
export function createZeroOpeningFixtureAccount(pool:Pool,opaque:unknown,input:unknown){
  if(process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REF_TYPE!=='branch'
    ||process.env.GITHUB_REF!=='refs/heads/m4-zero-opening-sealed-writer-qualification'||process.env.EXPENSEER_CI_ZERO_WRITER!=='1'
    ||process.env.DATABASE_URL!==undefined||process.platform!=='linux'||process.getuid?.()===0)throw new Error('Disposable zero-opening writer fixture required');
  const item=request.parse(input),proof=proofShape.parse(opaque);
  return inTransaction(pool,async client=>{
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await client.query('SET LOCAL search_path=pg_catalog,public');
    const identity=await client.query(`SELECT 1 FROM pg_roles WHERE rolname=current_user AND current_user='expenseer_fx_writer_test'
      AND current_user=session_user AND current_database()='expenseer_test' AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432
      AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication
      AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid)
      AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')`);
    if(identity.rowCount!==1)throw new Error('Disposable writer identity required');
    const prepared=await client.query<{result:unknown}>('SELECT expenseer_zero_account_fixture.begin_account($1,$2,$3,$4,$5,$6,$7) AS result',
      [proof,item.workspaceId,item.key,item.name,item.currency,item.contract,item.audience]);
    if(prepared.rowCount!==1)throw new Error('Fixture candidate unavailable');
    const sealed=result.parse(prepared.rows[0].result),receipt=sealed.account;
    const precision={AED:2,EUR:2,GBP:2,USD:2,JPY:0,KWD:3} as const;
    if(sealed.workspaceId!==item.workspaceId||sealed.contract!==item.contract||receipt.id!==item.key||receipt.name!==item.name
      ||receipt.currencyCode!==item.currency||receipt.minorDigits!==precision[item.currency])throw new Error('Fixture receipt mismatch');
    if(sealed.replayed)return receipt; // No new mutation; SQL already checked current authority and stored exact receipt.
    const scope={workspaceId:sealed.workspaceId,userId:sealed.userId};
    // Do NOT substitute an approximate SQL count for the existing exact
    // validated export structure/byte bound. The inserted candidate is visible
    // on this client through proof-bound read policies; rejection rolls back.
    if(sealed.contract==='personal-currency-v3')await requireCompleteCurrencyV3Snapshot(client,scope);
    else await requireCompleteCurrencySnapshot(client,scope);
    const finalized=await client.query<{result:unknown}>('SELECT expenseer_zero_account_fixture.finalize_account($1) AS result',[item.key]);
    if(finalized.rowCount!==1)throw new Error('Fixture finalization unavailable');
    const confirmed=account.parse(finalized.rows[0].result);
    if(JSON.stringify(confirmed)!==JSON.stringify(receipt))throw new Error('Fixture receipt mismatch');
    return confirmed;
  });
}
