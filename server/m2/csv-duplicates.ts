import type { Transaction, TransactionKind } from '../../shared/contracts.ts';
import { MAX_PAISE, parseRupees, validLedgerDate } from '../../shared/money.ts';
import { resolveCsvPreview } from './csv-resolve.ts';

type Resolution = ReturnType<typeof resolveCsvPreview>;
type Comparison = {
  kind: TransactionKind;
  accountId: string;
  destinationId: string | null;
  categoryId: string | null;
  occurredAt: string;
  notes: string;
};
type PossibleDuplicate = {
  records: number[];
  existingTransactionIds: string[];
};
type Review =
  | (Extract<Resolution, { ok: true }> & { possibleDuplicates: PossibleDuplicate[] })
  | Extract<Resolution, { ok: false }>
  | { ok: false; stage: 'transaction_snapshot'; index: number | null }
  | { ok: false; stage: 'reference_snapshot'; record: number };

const isUuid = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 36 && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

const isTimestamp = (value: unknown): value is string => typeof value === 'string' && validLedgerDate(value);

function comparisonKey(row: Comparison, paise: bigint): string | undefined {
  if (!isUuid(row.accountId) || !isTimestamp(row.occurredAt) || typeof row.notes !== 'string'
    || row.notes.length > 500 || row.notes.includes('\0') || paise <= 0n || paise > MAX_PAISE) return;

  const account = row.accountId.toLowerCase();
  if (row.kind === 'transfer') {
    if (row.categoryId !== null || !isUuid(row.destinationId) || row.destinationId.toLowerCase() === account) return;
  } else if ((row.kind !== 'expense' && row.kind !== 'income') || row.destinationId !== null || !isUuid(row.categoryId)) {
    return;
  }

  return JSON.stringify([row.kind, account, row.destinationId?.toLowerCase() ?? null,
    row.categoryId?.toLowerCase() ?? null, paise.toString(), Date.parse(row.occurredAt), row.notes]);
}

/** Review exact possible matches against only the caller's authorized workspace snapshot.
 * A missing match provides no guarantee about ledger completeness or import safety.
 */
export function reviewCsvDuplicates(
  text: string,
  mapping: Parameters<typeof resolveCsvPreview>[1],
  references: Parameters<typeof resolveCsvPreview>[2],
  transactions: readonly Readonly<Transaction>[],
): Review {
  const resolved = resolveCsvPreview(text, mapping, references);
  if (!resolved.ok) return resolved;
  if (!Array.isArray(transactions)) return { ok: false, stage: 'transaction_snapshot', index: null };

  const groups = new Map<string, PossibleDuplicate>();
  for (const { record, input } of resolved.rows) {
    const key = comparisonKey({ ...input, destinationId: input.destinationId ?? null,
      categoryId: input.categoryId ?? null }, parseRupees(input.amount));
    if (key === undefined) return { ok: false, stage: 'reference_snapshot', record };
    const group = groups.get(key);
    if (group) group.records.push(record);
    else groups.set(key, { records: [record], existingTransactionIds: [] });
  }

  const seenIds = new Set<string>();
  for (const [index, transaction] of transactions.entries()) {
    if (!transaction || !isUuid(transaction.id)) return { ok: false, stage: 'transaction_snapshot', index };
    const id = transaction.id.toLowerCase();
    if (seenIds.has(id)) return { ok: false, stage: 'transaction_snapshot', index };
    seenIds.add(id);
    if (transaction.voidedAt !== null) {
      if (!isTimestamp(transaction.voidedAt)) return { ok: false, stage: 'transaction_snapshot', index };
      continue;
    }

    const amount = transaction.amountPaise;
    if (typeof amount !== 'string' || !/^[1-9][0-9]{0,15}$/.test(amount) || /\s/.test(amount)) {
      return { ok: false, stage: 'transaction_snapshot', index };
    }
    const key = comparisonKey(transaction, BigInt(amount));
    if (key === undefined) return { ok: false, stage: 'transaction_snapshot', index };
    groups.get(key)?.existingTransactionIds.push(id);
  }

  const possibleDuplicates = [...groups.values()].filter(group => group.records.length > 1 || group.existingTransactionIds.length);
  for (const group of possibleDuplicates) group.existingTransactionIds.sort();
  return { ...resolved, possibleDuplicates };
}
