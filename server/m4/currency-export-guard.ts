import type { PoolClient } from 'pg';
import { HttpError } from '../error.ts';

/** The prospective table is absent in normal 001–012 deployments. Keep the
 * existence check and scoped read inside the caller's same read-only repeatable
 * read transaction. Never interpret a permission/query failure as an empty table.
 * Prospective schema changes must run offline before any permit is provisioned. */
export async function foreignCurrencyTableExists(client: PoolClient): Promise<boolean> {
  const result = await client.query<{ present: boolean }>(
    "SELECT pg_catalog.to_regclass('public.foreign_currency_accounts') IS NOT NULL AS present");
  if (result.rows.length !== 1 || typeof result.rows[0].present !== 'boolean') {
    throw new HttpError(422, 'export_snapshot_unavailable', 'A complete personal export is unavailable.');
  }
  return result.rows[0].present;
}

export async function requireLegacyCurrencyExport(client: PoolClient, workspaceId: string): Promise<void> {
  await requireNoManualDebtFixture(client, workspaceId);
  if (!await foreignCurrencyTableExists(client)) return;
  const result = await client.query<{ present: boolean }>(`SELECT EXISTS (SELECT 1 FROM public.foreign_currency_accounts
    WHERE workspace_id=$1) AS present`, [workspaceId]);
  if (result.rows.length !== 1 || result.rows[0].present !== false) {
    throw new HttpError(422, 'currency_export_required',
      'This workspace contains foreign currency accounts. A complete currency-aware export is required.');
  }
}

/** Only an isolated test fixture can currently create debt rows. Until a
 * coordinated complete personal export exists, never present an older
 * personal file as complete for a workspace containing those records.
 * Ordinary deployments have no fixture relation; missing/partial schemas
 * and denied queries must not be confused with an empty existing fixture. */
export async function requireNoManualDebtFixture(client:PoolClient,workspaceId:string):Promise<void>{
  const {rows}=await client.query<{debts:boolean;repayments:boolean}>(`SELECT
    pg_catalog.to_regclass('expenseer_debt_fixture.debts') IS NOT NULL AS debts,
    pg_catalog.to_regclass('expenseer_debt_fixture.repayments') IS NOT NULL AS repayments`);
  if(rows.length!==1||typeof rows[0].debts!=='boolean'||typeof rows[0].repayments!=='boolean'||rows[0].debts!==rows[0].repayments)
    throw new HttpError(422,'export_snapshot_unavailable','A complete personal export is unavailable.');
  if(!rows[0].debts)return;
  const present=await client.query<{present:boolean}>(`SELECT EXISTS(SELECT 1 FROM expenseer_debt_fixture.debts WHERE workspace_id=$1)
    OR EXISTS(SELECT 1 FROM expenseer_debt_fixture.repayments WHERE workspace_id=$1) AS present`,[workspaceId]);
  if(present.rows.length!==1||present.rows[0].present!==false)
    throw new HttpError(422,'debt_export_required','This workspace contains manual debt fixture records. No complete personal export is available.');
}
