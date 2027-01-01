import type { Pool } from 'pg';
import { requireLegacyCurrencyExport } from '../m4/currency-export-guard.ts';
import { rupeeInput } from '../../shared/money.ts';
import { inTransaction } from '../db.ts';
import { HttpError } from '../error.ts';
import type { Scope } from '../model.ts';
import { loadBoundedImportSnapshot } from './csv-snapshot.ts';

type Snapshot = Extract<Awaited<ReturnType<typeof loadBoundedImportSnapshot>>, { complete: true }>;
const bounds = { accounts: 1000, categories: 1000, transactions: 5000 } as const;
const columns = [
  'record_type', 'id', 'name', 'kind', 'currency', 'opening_balance_inr', 'balance_inr', 'archived_at',
  'account_id', 'destination_account_id', 'category_id', 'amount_inr', 'occurred_at', 'voided_at', 'notes',
] as const;
type Row = Partial<Record<(typeof columns)[number], string | null>>;

function spreadsheetText(value: string) {
  const leading = value.normalize('NFKC').replace(/^[\s\p{Cf}]+/u, '');
  return /^[=+@-]/.test(leading) || value.startsWith('\t') || value.startsWith('\r') || value.startsWith('\n')
    ? "'" + value : value;
}

const cell = (value: string) => '"' + value.replaceAll('"', '""') + '"';

/** One UTF-8 CSV with stable references linking accounts, categories and transactions. */
export function formatPersonalCsv(snapshot: Snapshot) {
  const records = [columns.join(',')];
  const append = (row: Row) => records.push(columns.map(column => cell(row[column] ?? '')).join(','));
  for (const account of snapshot.references.accounts) {
    append({ record_type: 'account', id: account.id, name: spreadsheetText(account.name), kind: account.kind,
      currency: account.currency, opening_balance_inr: rupeeInput(account.openingPaise),
      balance_inr: rupeeInput(account.balancePaise), archived_at: account.archivedAt });
  }
  for (const category of snapshot.references.categories) {
    append({ record_type: 'category', id: category.id, name: spreadsheetText(category.name), kind: category.kind,
      archived_at: category.archivedAt });
  }
  for (const item of snapshot.transactions) {
    append({ record_type: 'transaction', id: item.id, kind: item.kind, currency: 'INR',
      account_id: item.accountId, destination_account_id: item.destinationId, category_id: item.categoryId,
      amount_inr: rupeeInput(item.amountPaise), occurred_at: item.occurredAt, voided_at: item.voidedAt,
      notes: spreadsheetText(item.notes) });
  }
  return '\uFEFF' + records.join('\r\n') + '\r\n';
}

export async function readPersonalCsv(pool: Pool, scope: Readonly<Scope>) {
  return inTransaction(pool, async client => {
    await requireLegacyCurrencyExport(client, scope.workspaceId);
    const snapshot = await loadBoundedImportSnapshot(client, scope, bounds);
    if (!snapshot.complete || snapshot.workspaceId !== scope.workspaceId) {
      throw new HttpError(422, 'export_snapshot_unavailable',
        'A complete personal export is unavailable. No partial CSV was generated.');
    }
    return formatPersonalCsv(snapshot);
  }, true);
}
