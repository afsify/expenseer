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
  if (!await foreignCurrencyTableExists(client)) return;
  const result = await client.query<{ present: boolean }>(`SELECT EXISTS (SELECT 1 FROM public.foreign_currency_accounts
    WHERE workspace_id=$1) AS present`, [workspaceId]);
  if (result.rows.length !== 1 || result.rows[0].present !== false) {
    throw new HttpError(422, 'currency_export_required',
      'This workspace contains foreign currency accounts. A complete currency-aware export is required.');
  }
}
