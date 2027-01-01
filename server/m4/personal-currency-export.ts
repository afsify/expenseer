import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { accountKinds } from '../../shared/contracts.ts';
import { inTransaction } from '../db.ts';
import { check, HttpError, missing } from '../error.ts';
import type { Scope } from '../model.ts';
import { identifier } from '../validation.ts';
import { loadBoundedImportSnapshot } from '../m2/csv-snapshot.ts';
import { foreignCurrencyTableExists, requireNoManualDebtFixture, requireNoManualInvestmentFixture, requireNoManualCardFixture } from './currency-export-guard.ts';

export const personalCurrencyExportContract = 'personal-currency-v2';
export const personalCurrencyExportMime = 'application/json';
const bounds = { accounts: 1000, categories: 1000, transactions: 5000 } as const;
const maxForeignAccounts = 1000;
const maxBytes = 32 * 1024 * 1024;
const scopeInput = z.strictObject({ workspaceId: identifier, userId: identifier });
const currency = z.enum(['AED', 'EUR', 'GBP', 'JPY', 'KWD', 'USD']);
const precision = { AED: 2, EUR: 2, GBP: 2, JPY: 0, KWD: 3, USD: 2 } as const;
const timestamp = z.iso.datetime({ precision: 3 });
const foreignAccount = z.strictObject({
  id: identifier, name: z.string().min(1).max(80), kind: z.enum(accountKinds),
  currencyCode: currency, minorDigits: z.number().int().min(0).max(3),
  openingMinor: z.string().regex(/^(?:0|-?[1-9][0-9]{0,15})(?![\s\S])/).pipe(z.string().refine(value =>
    BigInt(value) >= -9000000000000000n && BigInt(value) <= 9000000000000000n)),
  version: z.number().int().min(1).max(2147483647),
  archivedAt: timestamp.nullable(), createdAt: timestamp,
}).refine(row => precision[row.currencyCode] === row.minorDigits);

function unavailable(): never {
  throw new HttpError(422, 'currency_export_unavailable',
    'A complete currency-aware ledger export is unavailable. No partial file was generated.');
}

/** Prospective, default-off, owner-only in-memory JSON export.
 * Only a separately gated rehearsal HTTP route; no permit creation, importer, external transfer or posting.
 * Complete for legacy personal export entities plus existing real foreign
 * opening-account records; not an application/database backup. */
export async function readPersonalCurrencyJson(pool: Pool, raw: Scope,
  release: Readonly<{ enabled?: boolean; exportContract?: string }> = {}): Promise<string> {
  if (release.enabled !== true || release.exportContract !== personalCurrencyExportContract) missing('Currency export');
  const scope = check(scopeInput, raw);
  return inTransaction(pool, client => currencySnapshot(client, scope), true);
}

/** Guard account insert in the caller's transaction, while both currency
 * and ordinary workspace mutation locks are held. Includes the new row. */
export async function requireCompleteCurrencySnapshot(client: PoolClient, scope: Scope): Promise<void> {
  await currencySnapshot(client, scope);
}

async function currencySnapshot(client: PoolClient, scope: Scope): Promise<string> {
  const base = await readCurrencyBaseSnapshot(client, scope);
  const table = await client.query<{ present: boolean }>("SELECT pg_catalog.to_regclass('public.foreign_currency_transfer_records') IS NOT NULL AS present");
  if (table.rows.length !== 1 || typeof table.rows[0].present !== 'boolean') unavailable();
  if (table.rows[0].present) {
    const pairs = await client.query<{ present: boolean }>(`SELECT EXISTS (SELECT 1 FROM public.foreign_currency_transfer_records
      WHERE workspace_id=$1) AS present`, [scope.workspaceId]);
    if (pairs.rows.length !== 1 || pairs.rows[0].present !== false) {
      throw new HttpError(422, 'currency_v3_export_required', 'This workspace contains foreign transfer records. A version 3 currency export is required.');
    }
  }
  const body = JSON.stringify(base, null, 2) + '\n';
  if (Buffer.byteLength(body, 'utf8') > maxBytes) unavailable();
  return body;
}

/** Internal trusted service helper for v3. This base omits transfer records
 * and must never be returned as a complete download independently. */
export async function readCurrencyBaseSnapshot(client: PoolClient, scope: Scope) {
  const owner = await client.query(`SELECT 1 FROM public.memberships m
    JOIN public.users u ON u.id=m.user_id AND u.verified_at IS NOT NULL
    JOIN public.subscriptions s ON s.workspace_id=m.workspace_id AND s.plan_code='free' AND s.status='active'
    WHERE m.workspace_id=$1 AND m.user_id=$2 AND m.role='owner'
    AND NOT EXISTS (SELECT 1 FROM public.operational_admins a WHERE a.user_id=m.user_id)`, [scope.workspaceId, scope.userId]);
  if (owner.rowCount !== 1 || !await foreignCurrencyTableExists(client)) missing('Currency export');
  const permit = await client.query(`SELECT 1 FROM public.foreign_currency_release_permits
    WHERE workspace_id=$1 AND owner_user_id=$2 AND export_contract=$3`, [scope.workspaceId, scope.userId, personalCurrencyExportContract]);
  if (permit.rowCount !== 1) missing('Currency export');
  await requireNoManualDebtFixture(client, scope.workspaceId);
  await requireNoManualInvestmentFixture(client, scope.workspaceId);
  await requireNoManualCardFixture(client, scope.workspaceId);

  const snapshot = await loadBoundedImportSnapshot(client, scope, bounds);
  if (!snapshot.complete || snapshot.workspaceId !== scope.workspaceId) unavailable();
  const { rows } = await client.query(`SELECT id,name,kind,currency_code AS "currencyCode",minor_digits AS "minorDigits",
    opening_minor::text AS "openingMinor", version,
    to_char(archived_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "archivedAt",
    to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "createdAt"
    FROM public.foreign_currency_accounts WHERE workspace_id=$1 AND owner_user_id=$2
    ORDER BY currency_code,id LIMIT $3`, [scope.workspaceId, scope.userId, maxForeignAccounts + 1]);
  const parsed = z.array(foreignAccount).max(maxForeignAccounts).safeParse(rows);
  if (!parsed.success || new Set(parsed.data.map(row => row.id)).size !== parsed.data.length) unavailable();
  const workspaceCount = await client.query<{ count: string }>(`SELECT count(*)::text AS count
    FROM public.foreign_currency_accounts WHERE workspace_id=$1`, [scope.workspaceId]);
  if (workspaceCount.rows.length !== 1 || workspaceCount.rows[0].count !== String(parsed.data.length)) unavailable();

  // Separate typed namespaces, no mixed-currency total. JSON strings are
  // inert data; there are no spreadsheet cells, formulas or HTML interpolation.
  return {
    format: personalCurrencyExportContract,
    inrLedger: {
      currencyCode: 'INR', minorDigits: 2,
      accounts: snapshot.references.accounts.map(row => ({
        id: row.id, name: row.name, kind: row.kind, currencyCode: 'INR', minorDigits: 2,
        openingMinor: row.openingPaise, balanceMinor: row.balancePaise, archivedAt: row.archivedAt, version: row.version,
      })),
      categories: snapshot.references.categories.map(row => ({
        id: row.id, name: row.name, kind: row.kind, archivedAt: row.archivedAt, version: row.version,
      })),
      transactions: snapshot.transactions.map(row => ({
        id: row.id, kind: row.kind, currencyCode: 'INR', minorDigits: 2,
        accountId: row.accountId, destinationId: row.destinationId, categoryId: row.categoryId,
        amountMinor: row.amountPaise, occurredAt: row.occurredAt, voidedAt: row.voidedAt, notes: row.notes, version: row.version,
      })),
    },
    foreignOpeningAccounts: parsed.data,
  };
}
