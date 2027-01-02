import type { Pool } from 'pg';
import { z } from 'zod';
import { inTransaction } from '../../server/db.ts';
import { requireLegacyMutationCurrencyAdmission } from '../../server/m4/legacy-mutation-admission.ts';

const uuid=z.uuid();
const request=z.strictObject({workspaceId:uuid,key:uuid,name:z.literal('fixture-added-category'),audience:z.literal('legacy-category-fixture-v1')});
const proofShape=z.string().regex(/^[0-9a-f-]{72}$/);
const category=z.strictObject({id:uuid,name:z.literal('fixture-added-category'),kind:z.literal('expense'),archivedAt:z.null(),version:z.literal(1)});
const result=z.strictObject({replayed:z.boolean(),workspaceId:uuid,userId:uuid,category});
/** Trusted CI-only fixed metadata command with the current exact admission
 * helper on the same transaction. A compromised trusted writer could
 * intentionally call finalize without admission: not release clearance. */
export function createFixedFixtureCategory(pool:Pool,opaque:unknown,input:unknown){
  if(process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REF_TYPE!=='branch'
    ||process.env.GITHUB_REF!=='refs/heads/m4-sealed-legacy-category-qualification'||process.env.EXPENSEER_CI_LEGACY_CATEGORY!=='1'
    ||process.env.DATABASE_URL!==undefined||process.platform!=='linux'||process.getuid?.()===0)throw new Error('Disposable legacy category fixture required');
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
    const prepared=await client.query<{result:unknown}>('SELECT expenseer_legacy_category_fixture.begin_category($1,$2,$3,$4,$5) AS result',
      [proof,item.workspaceId,item.key,item.name,item.audience]);
    if(prepared.rowCount!==1)throw new Error('Fixture candidate unavailable');
    const sealed=result.parse(prepared.rows[0].result),receipt=sealed.category;
    if(sealed.workspaceId!==item.workspaceId||receipt.id!==item.key||receipt.name!==item.name)throw new Error('Fixture receipt mismatch');
    if(sealed.replayed)return receipt;
    await requireLegacyMutationCurrencyAdmission(client,{workspaceId:sealed.workspaceId,userId:sealed.userId});
    const finalized=await client.query<{result:unknown}>('SELECT expenseer_legacy_category_fixture.finalize_category($1) AS result',[item.key]);
    if(finalized.rowCount!==1)throw new Error('Fixture finalization unavailable');
    const confirmed=category.parse(finalized.rows[0].result);
    if(JSON.stringify(confirmed)!==JSON.stringify(receipt))throw new Error('Fixture receipt mismatch');
    return confirmed;
  });
}
