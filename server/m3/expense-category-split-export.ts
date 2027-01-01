import type { Pool } from 'pg';
import type { Page, Transaction } from '../../shared/contracts.ts';
import { inTransaction } from '../db.ts';
import { HttpError, missing } from '../error.ts';
import { history } from '../ledger.ts';
import type { HistoryFilters } from '../ledger.ts';
import type { Scope } from '../model.ts';

const format = 'expenseer-split-history-v1';
type Allocation = { categoryId: string; categoryName: string; amountPaise: string };
type Detail = { id: string; split: boolean; reportingExcluded: boolean; allocations: Allocation[] };
type ExportItem = Transaction & { reportingExcluded: boolean; allocations: Allocation[] };
type ExportPage = Page<ExportItem> & { format: typeof format };

function unavailable(): never {
  throw new HttpError(422, 'split_export_unavailable', 'The expense split data is incomplete. No export was generated.');
}

export async function readSplitHistoryExport(pool: Pool, scope: Scope, filters: HistoryFilters): Promise<ExportPage> {
  return inTransaction(pool, async client => {
    const owner = await client.query(`SELECT 1 FROM memberships
      WHERE workspace_id = $1 AND user_id = $2 AND role = 'owner'`, [scope.workspaceId, scope.userId]);
    if (owner.rowCount !== 1) missing('Transaction export');
    const page = await history(client, scope.workspaceId, filters);
    if (!page.items.length) return { format, items: [], nextCursor: page.nextCursor };
    const { rows } = await client.query<Detail>(`
      SELECT t.id, (s.transaction_id IS NOT NULL) AS split, COALESCE((
        SELECT e.excluded FROM reporting_exclusion_events e
        WHERE e.workspace_id = t.workspace_id AND e.transaction_id = t.id
        ORDER BY e.transaction_version DESC LIMIT 1
      ), false) AS "reportingExcluded", COALESCE((
        SELECT jsonb_agg(jsonb_build_object('categoryId', a.category_id, 'categoryName', c.name,
          'amountPaise', a.amount_paise::text) ORDER BY a.category_id)
        FROM expense_category_allocations a JOIN categories c
          ON c.workspace_id = a.workspace_id AND c.id = a.category_id AND c.kind = 'expense'
        WHERE a.workspace_id = t.workspace_id AND a.transaction_id = t.id
      ), '[]'::jsonb) AS allocations
      FROM transactions t LEFT JOIN expense_category_splits s
        ON s.workspace_id = t.workspace_id AND s.transaction_id = t.id
      WHERE t.workspace_id = $1 AND t.id = ANY($2::uuid[])`, [scope.workspaceId, page.items.map(item => item.id)]);
    const detail = new Map(rows.map(row => [row.id, row]));
    if (rows.length !== page.items.length || detail.size !== rows.length) unavailable();
    const items = page.items.map(item => {
      const entry = detail.get(item.id);
      if (!entry) unavailable();
      const allocations = entry.allocations;
      if (entry.split) {
        if (item.kind !== 'expense' || allocations.length < 2 || allocations.length > 8
            || new Set(allocations.map(line => line.categoryId)).size !== allocations.length
            || allocations.some(line => !/^[1-9][0-9]{0,15}$/.test(line.amountPaise))
            || allocations.reduce((sum, line) => sum + BigInt(line.amountPaise), 0n).toString() !== item.amountPaise) {
          unavailable();
        }
      } else if (allocations.length) unavailable();
      return { ...item, reportingExcluded: entry.reportingExcluded, allocations };
    });
    return { format, items, nextCursor: page.nextCursor };
  }, true);
}

const columns = ['format', 'id', 'kind', 'account_id', 'account_name', 'destination_account_id', 'destination_account_name',
  'category_id', 'category_name', 'amount_paise', 'occurred_at', 'voided_at', 'version', 'notes',
  'reporting_excluded', 'allocations_json'];

function csvCell(input: string) {
  const leading = input.normalize('NFKC').replace(/^[\s\p{Cf}]+/u, '');
  const unsafe = /^[=+@-]/.test(leading) || input.startsWith('\t') || input.startsWith('\r') || input.startsWith('\n');
  const safe = unsafe ? "'" + input : input;
  return '"' + safe.replaceAll('"', '""') + '"';
}

export function formatSplitHistoryCsv(page: ExportPage) {
  const records = page.items.map(item => [page.format, item.id, item.kind, item.accountId, item.accountName,
    item.destinationId ?? '', item.destinationName ?? '', item.categoryId ?? '', item.categoryName ?? '',
    item.amountPaise, new Date(item.occurredAt).toISOString(), item.voidedAt ? new Date(item.voidedAt).toISOString() : '',
    String(item.version), item.notes, String(item.reportingExcluded), JSON.stringify(item.allocations)].map(csvCell).join(','));
  return '\uFEFF' + [columns.join(','), ...records].join('\r\n') + '\r\n';
}
