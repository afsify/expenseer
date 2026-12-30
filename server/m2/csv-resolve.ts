import type { Account, Category, TransactionInput } from '../../shared/contracts.ts';
import { rupeeInput } from '../../shared/money.ts';
import { previewCsv } from './csv-format.ts';

type CsvPreview = ReturnType<typeof previewCsv>;
type InvalidPreview = Extract<CsvPreview, { ok: false }>;
type WorkspaceSnapshot = {
  accounts: readonly Readonly<Account>[];
  categories: readonly Readonly<Category>[];
};
type Reason = 'missing' | 'ambiguous' | 'archived' | 'wrong_direction' | 'same_account';
type ReferenceIssue = { record: number; field: 'account' | 'category' | 'destination'; code: Reason };
type ResolvedRow = { record: number; input: TransactionInput };
type Resolution =
  | { ok: true; headers: string[]; rows: ResolvedRow[] }
  | { ok: false; stage: 'preview'; issues: InvalidPreview['issues'] }
  | { ok: false; stage: 'references'; issues: ReferenceIssue[] };

type Entry = { id: string; name: string; archivedAt: string | null };
type Match = { id: string } | { code: Reason };

const labelKey = (label: string) => label.normalize('NFKC').trim().toLowerCase();

function indexNames<T extends Entry>(entries: readonly Readonly<T>[]) {
  const names = new Map<string, Readonly<T>[]>();
  for (const entry of entries) {
    const key = labelKey(entry.name);
    const existing = names.get(key);
    if (existing) existing.push(entry);
    else names.set(key, [entry]);
  }
  return names;
}

function uniqueActive(matches: readonly Readonly<Entry>[]): Match {
  if (!matches.length) return { code: 'missing' };
  if (matches.length !== 1) return { code: 'ambiguous' };
  return matches[0].archivedAt === null ? { id: matches[0].id } : { code: 'archived' };
}

/** The caller supplies a previously authorized, single-workspace snapshot.
 * The resolver does not establish tenancy, query current state, or persist anything.
 * CSV data goes through the parser internally, and references only match snapshot names.
 */
export function resolveCsvPreview(text: string, mapping: Parameters<typeof previewCsv>[1], snapshot: WorkspaceSnapshot): Resolution {
  const preview = previewCsv(text, mapping);
  if (!preview.ok) return { ok: false, stage: 'preview', issues: preview.issues };

  const accounts = indexNames(snapshot.accounts);
  const categories = indexNames(snapshot.categories);
  const rows: ResolvedRow[] = [];
  const issues: ReferenceIssue[] = [];

  for (const row of preview.rows) {
    const account = uniqueActive(accounts.get(labelKey(row.account)) ?? []);
    if ('code' in account) issues.push({ record: row.record, field: 'account', code: account.code });

    const reference = row.kind === 'transfer' ? 'destination' : 'category';
    let match: Match;
    if (row.kind === 'transfer') {
      match = uniqueActive(accounts.get(labelKey(row.destination ?? '')) ?? []);
      if ('id' in account && 'id' in match && account.id.toLowerCase() === match.id.toLowerCase()) {
        match = { code: 'same_account' };
      }
    } else {
      const named = categories.get(labelKey(row.category ?? '')) ?? [];
      const matchingDirection = named.filter(category => category.kind === row.kind);
      match = named.length && !matchingDirection.length ? { code: 'wrong_direction' } : uniqueActive(matchingDirection);
    }
    if ('code' in match) issues.push({ record: row.record, field: reference, code: match.code });
    if ('code' in account || 'code' in match) continue;

    rows.push({ record: row.record, input: {
      kind: row.kind,
      accountId: account.id,
      amount: rupeeInput(row.amountPaise),
      occurredAt: row.occurredAt,
      notes: row.notes,
      ...(reference === 'destination' ? { destinationId: match.id } : { categoryId: match.id }),
    } });
  }

  return issues.length ? { ok: false, stage: 'references', issues } : { ok: true, headers: preview.headers, rows };
}
