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
  await requireNoManualInvestmentFixture(client, workspaceId);
  await requireNoManualCardFixture(client, workspaceId);
  await requireNoForeignCurrencyRecords(client, workspaceId);
}

export async function requireNoForeignCurrencyRecords(client:PoolClient,workspaceId:string):Promise<void>{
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

/** Legacy complete exports and standalone incompatible fixture domains must
 * not omit manual investment rows or silently treat a partial schema as empty. */
export async function requireNoManualInvestmentFixture(client:PoolClient,workspaceId:string):Promise<void>{
  const {rows}=await client.query<{holdings:boolean;valuations:boolean}>(`SELECT
    pg_catalog.to_regclass('expenseer_investment_fixture.holdings') IS NOT NULL AS holdings,
    pg_catalog.to_regclass('expenseer_investment_fixture.valuations') IS NOT NULL AS valuations`);
  if(rows.length!==1||typeof rows[0].holdings!=='boolean'||typeof rows[0].valuations!=='boolean'||rows[0].holdings!==rows[0].valuations)
    throw new HttpError(422,'export_snapshot_unavailable','A complete personal export is unavailable.');
  if(!rows[0].holdings)return;
  const present=await client.query<{present:boolean}>(`SELECT EXISTS(SELECT 1 FROM expenseer_investment_fixture.holdings WHERE workspace_id=$1)
    OR EXISTS(SELECT 1 FROM expenseer_investment_fixture.valuations WHERE workspace_id=$1) AS present`,[workspaceId]);
  if(present.rows.length!==1||present.rows[0].present!==false)
    throw new HttpError(422,'investment_export_required','This workspace contains manual investment fixture records. No complete personal export is available.');
}

/** Disposable card-statement records are not in legacy or currency-aware
 * personal exports. A missing half-schema or inaccessible query fails closed. */
export async function requireNoManualCardFixture(client:PoolClient,workspaceId:string):Promise<void>{
  const {rows}=await client.query<{statements:boolean;credits:boolean}>(`SELECT
    pg_catalog.to_regclass('expenseer_card_fixture.statements') IS NOT NULL AS statements,
    pg_catalog.to_regclass('expenseer_card_fixture.credits') IS NOT NULL AS credits`);
  if(rows.length!==1||typeof rows[0].statements!=='boolean'||typeof rows[0].credits!=='boolean'||rows[0].statements!==rows[0].credits)
    throw new HttpError(422,'export_snapshot_unavailable','A complete personal export is unavailable.');
  if(!rows[0].statements)return;
  const present=await client.query<{present:boolean}>(`SELECT EXISTS(SELECT 1 FROM expenseer_card_fixture.statements WHERE workspace_id=$1)
    OR EXISTS(SELECT 1 FROM expenseer_card_fixture.credits WHERE workspace_id=$1) AS present`,[workspaceId]);
  if(present.rows.length!==1||present.rows[0].present!==false)
    throw new HttpError(422,'card_export_required','This workspace contains manual card statement fixture records. No complete personal export is available.');
}
