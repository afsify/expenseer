import type { PoolClient } from 'pg';
import type { Scope } from '../model.ts';
import { HttpError } from '../error.ts';
import { foreignCurrencyTableExists } from './currency-export-guard.ts';
import { requireCompleteCurrencySnapshot } from './personal-currency-export.ts';
import { requireCompleteCurrencyV3Snapshot, requireTransferOwner } from './foreign-currency-transfers.ts';

function blocked(): never {
  throw new HttpError(422,'currency_export_admission_unavailable',
    'This change cannot be saved because a complete currency-aware ledger export would be unavailable. No change was saved.');
}

/**
 * Run only inside the existing workspace-mutation transaction, after the new
 * command effects and before its idempotency receipt is persisted. Every
 * runCommand writer shares the lock with real opening-account and paired
 * transfer admission. Missing 013 (ordinary deployments) and empty foreign
 * data are no-ops; never turn a failed query into an empty result.
 * No additional row lock is acquired here (the workspace lock is already held).
 * Prospective schema/permit changes are still offline operations.
 */
export async function requireLegacyMutationCurrencyAdmission(client:PoolClient,scope:Scope):Promise<void>{
  if(!await foreignCurrencyTableExists(client))return;
  const accounts=await client.query<{present:boolean}>(`SELECT EXISTS (
    SELECT 1 FROM public.foreign_currency_accounts WHERE workspace_id=$1) AS present`,[scope.workspaceId]);
  if(accounts.rows.length!==1||typeof accounts.rows[0].present!=='boolean')blocked();
  if(!accounts.rows[0].present)return;
  const schema=await client.query<{pairs:boolean;permits:boolean}>(`SELECT
    pg_catalog.to_regclass('public.foreign_currency_transfer_records') IS NOT NULL AS pairs,
    pg_catalog.to_regclass('public.foreign_currency_transfer_release_permits') IS NOT NULL AS permits`);
  if(schema.rows.length!==1||typeof schema.rows[0].pairs!=='boolean'||typeof schema.rows[0].permits!=='boolean'
    ||schema.rows[0].pairs!==schema.rows[0].permits)blocked();
  let v3=false;
  if(schema.rows[0].pairs){
    const status=await client.query<{records:boolean;permit:boolean}>(`SELECT EXISTS(
      SELECT 1 FROM public.foreign_currency_transfer_records WHERE workspace_id=$1) AS records,
      EXISTS(SELECT 1 FROM public.foreign_currency_transfer_release_permits
        WHERE workspace_id=$1 AND owner_user_id=$2 AND export_contract='personal-currency-v3') AS permit`,
      [scope.workspaceId,scope.userId]);
    if(status.rows.length!==1||typeof status.rows[0].records!=='boolean'||typeof status.rows[0].permit!=='boolean')blocked();
    v3=status.rows[0].records||status.rows[0].permit;
  }
  try{
    if(v3){
      await requireTransferOwner(client,scope,true);
      await requireCompleteCurrencyV3Snapshot(client,scope);
    }else await requireCompleteCurrencySnapshot(client,scope);
  }catch(error){
    if(error instanceof HttpError&&(error.status===404||error.status===422))blocked();
    throw error;
  }
}
