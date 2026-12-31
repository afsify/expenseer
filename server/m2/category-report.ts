import type { Direction, Transaction } from '../../shared/contracts.ts';
import { MAX_PAISE, validLedgerDate } from '../../shared/money.ts';

type ReportRow = Readonly<Pick<Transaction, 'id' | 'kind' | 'categoryId' | 'categoryName' |
  'amountPaise' | 'occurredAt' | 'voidedAt'> & { allocations?: unknown }>;
type Group = { categoryId: string; categoryName: string; kind: Direction; amountPaise: string; count: number };
type Accumulator = Omit<Group, 'amountPaise'> & { total: bigint; labelAt: number; labelRow: string };
type Report =
  | { ok: true; from: string; to: string; incomePaise: string; expensesPaise: string; netFlowPaise: string; groups: Group[] }
  | { ok: false; code: 'invalid_range' | 'invalid_snapshot' }
  | { ok: false; code: 'invalid_row' | 'duplicate_row' | 'category_direction'; index: number };

const timestamp = (value: unknown): value is string => typeof value === 'string' && validLedgerDate(value);
const uuid = (value: unknown): value is string => typeof value === 'string' && value.length === 36
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
const name = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
  // eslint-disable-next-line no-control-regex -- Reject control characters in category labels.
  && value.length <= 80 && !/[\u0000-\u001f\u007f]/.test(value);

/** Aggregate a complete, caller-authorized workspace ledger slice over [from, to).
 * Group by durable category ID. If labels differ, use the label from the latest
 * included instant, breaking ties by transaction ID.
 */
export function categoryReport(rows: readonly ReportRow[], from: string, to: string): Report {
  if (!timestamp(from) || !timestamp(to)) return { ok: false, code: 'invalid_range' };
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (start >= end) return { ok: false, code: 'invalid_range' };
  if (!Array.isArray(rows)) return { ok: false, code: 'invalid_snapshot' };

  const groups = new Map<string, Accumulator>();
  const directions = new Map<string, Direction>();
  const seen = new Set<string>();
  let income = 0n;
  let expenses = 0n;
  for (const [index, row] of rows.entries()) {
    if (!row || !uuid(row.id) || !timestamp(row.occurredAt)
        || (row.voidedAt !== null && !timestamp(row.voidedAt))
        || typeof row.amountPaise !== 'string' || !/^[1-9][0-9]{0,15}(?![\s\S])/.test(row.amountPaise)) {
      return { ok: false, code: 'invalid_row', index };
    }
    const total = BigInt(row.amountPaise);
    if (total > MAX_PAISE) return { ok: false, code: 'invalid_row', index };
    const rowId = row.id.toLowerCase();
    if (seen.has(rowId)) return { ok: false, code: 'duplicate_row', index };
    seen.add(rowId);

    if (row.kind === 'transfer') {
      if (row.categoryId !== null || row.categoryName !== null) return { ok: false, code: 'invalid_row', index };
      continue;
    }
    if ((row.kind !== 'income' && row.kind !== 'expense') || !uuid(row.categoryId) || !name(row.categoryName)) {
      return { ok: false, code: 'invalid_row', index };
    }
    const categoryId = row.categoryId.toLowerCase();
    const direction = directions.get(categoryId);
    if (direction && direction !== row.kind) return { ok: false, code: 'category_direction', index };
    directions.set(categoryId, row.kind);

    const at = Date.parse(row.occurredAt);
    if (row.voidedAt !== null || at < start || at >= end) continue;
    if (row.kind === 'income') income += total;
    else expenses += total;
    const lines: { categoryId: string; categoryName: string; amount: bigint }[] = [];
    if (row.allocations === undefined || row.allocations === null) {
      lines.push({ categoryId, categoryName: row.categoryName, amount: total });
    } else {
      if (row.kind !== 'expense' || !Array.isArray(row.allocations) || row.allocations.length < 2 || row.allocations.length > 8) {
        return { ok: false, code: 'invalid_row', index };
      }
      const ids = new Set<string>();
      let allocated = 0n;
      for (const part of row.allocations as unknown[]) {
        if (!part || typeof part !== 'object' || !('categoryId' in part) || !uuid(part.categoryId)
          || !('categoryName' in part) || !name(part.categoryName) || !('amountPaise' in part)
          || typeof part.amountPaise !== 'string' || !/^[1-9][0-9]{0,15}(?![\s\S])/.test(part.amountPaise)) {
          return { ok: false, code: 'invalid_row', index };
        }
        const id = part.categoryId.toLowerCase();
        if (ids.has(id)) return { ok: false, code: 'invalid_row', index };
        ids.add(id);
        const amount = BigInt(part.amountPaise);
        allocated += amount;
        lines.push({ categoryId: id, categoryName: part.categoryName, amount });
      }
      if (allocated !== total) return { ok: false, code: 'invalid_row', index };
    }
    for (const line of lines) {
      const existingDirection = directions.get(line.categoryId);
      if (existingDirection && existingDirection !== row.kind) return { ok: false, code: 'category_direction', index };
      directions.set(line.categoryId, row.kind);
      const group = groups.get(line.categoryId);
      if (!group) {
        groups.set(line.categoryId, { categoryId: line.categoryId, categoryName: line.categoryName, kind: row.kind,
          count: 1, total: line.amount, labelAt: at, labelRow: rowId });
        continue;
      }
      group.total += line.amount;
      group.count++;
      if (at > group.labelAt || (at === group.labelAt && rowId > group.labelRow)) {
        group.categoryName = line.categoryName;
        group.labelAt = at;
        group.labelRow = rowId;
      }
    }
  }

  const ordered = [...groups.values()].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'income' ? -1 : 1;
    return a.categoryId < b.categoryId ? -1 : 1;
  });
  return { ok: true, from: new Date(start).toISOString(), to: new Date(end).toISOString(),
    incomePaise: income.toString(), expensesPaise: expenses.toString(), netFlowPaise: (income - expenses).toString(),
    groups: ordered.map(({ categoryId, categoryName, kind, count, total }) =>
      ({ categoryId, categoryName, kind, count, amountPaise: total.toString() })) };
}
