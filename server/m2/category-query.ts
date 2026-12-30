import type { Pool } from 'pg';
import { z } from 'zod';
import { check, HttpError } from '../error.ts';
import type { Scope } from '../model.ts';
import { validLedgerDate } from '../../shared/money.ts';
import { categoryReport } from './category-report.ts';

const timestamp = z.string().refine(validLedgerDate, 'Enter a valid timestamp with a time-zone offset.');
const range = z.strictObject({ from: timestamp, to: timestamp })
  .refine(value => Date.parse(value.from) < Date.parse(value.to), 'The end time must follow the start time.');
const maxRows = 5000;
type Row = Parameters<typeof categoryReport>[0][number];
type DbRow = Omit<Row, 'occurredAt' | 'voidedAt'> & {
  workspaceId: string;
  occurredAt: Date | string;
  voidedAt: Date | string | null;
};

const reportRows = `
  SELECT t.workspace_id AS "workspaceId", t.id, t.kind, t.category_id AS "categoryId",
    c.name AS "categoryName", t.amount_paise::text AS "amountPaise", t.occurred_at AS "occurredAt",
    t.voided_at AS "voidedAt"
  FROM transactions t
  LEFT JOIN categories c ON c.workspace_id = t.workspace_id AND c.id = t.category_id
  WHERE t.workspace_id = $1::uuid AND t.occurred_at >= $2::timestamptz AND t.occurred_at < $3::timestamptz
    AND t.voided_at IS NULL AND t.kind IN ('income', 'expense')
  ORDER BY t.occurred_at DESC, t.id DESC
  LIMIT $4`;

function ledgerTimestamp(value: Date | string): string {
  if (typeof value === 'string') return value;
  return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : '';
}

export async function readCategoryReport(pool: Pool, scope: Readonly<Scope>, query: unknown) {
  const { from, to } = check(range, query);
  const { rows } = await pool.query<DbRow>(reportRows, [scope.workspaceId, from, to, maxRows + 1]);
  if (rows.length > maxRows) {
    throw new HttpError(422, 'report_range_too_large', 'Choose a shorter range to include all matching transactions.');
  }
  const invalid = () => new HttpError(500, 'report_snapshot_unavailable', 'Expenseer could not verify this report.');
  const snapshot: Row[] = [];
  for (const row of rows) {
    if (!row || row.workspaceId !== scope.workspaceId.toLowerCase()) throw invalid();
    snapshot.push({ ...row, occurredAt: ledgerTimestamp(row.occurredAt),
      voidedAt: row.voidedAt === null ? null : ledgerTimestamp(row.voidedAt) });
  }
  const report = categoryReport(snapshot, from, to);
  if (!report.ok) throw invalid();
  return report;
}
