import { z } from 'zod';
import { identifier } from '../validation.ts';
import { accountKinds, directions, transactionKinds } from '../../shared/contracts.ts';
import { MAX_PAISE, validLedgerDate } from '../../shared/money.ts';
import type { LoadBoundedImportSnapshot } from './csv-command.ts';

const maximum = { accounts: 1000, categories: 1000, transactions: 5000 };
const incomplete = { complete: false } as const;

// The second transfer leg and the treatment of voids mirror ledger_entries.
// Balance projections are usable only when the bounded ledger is complete.
const selectSnapshot = `
WITH bounded_accounts AS (
  SELECT id, name, kind, currency, opening_paise, archived_at, version
  FROM accounts WHERE workspace_id = $1::uuid ORDER BY id LIMIT $2
), bounded_categories AS (
  SELECT id, name, kind, archived_at, version
  FROM categories WHERE workspace_id = $1::uuid ORDER BY id LIMIT $3
), bounded_transactions AS (
  SELECT id, kind, account_id, destination_id, category_id, amount_paise, occurred_at, notes, voided_at, version
  FROM transactions WHERE workspace_id = $1::uuid ORDER BY occurred_at DESC, id DESC LIMIT $4
), account_legs AS (
  SELECT account_id, CASE WHEN kind = 'income' THEN amount_paise ELSE -amount_paise END AS signed_paise, voided_at
  FROM bounded_transactions
  UNION ALL
  SELECT destination_id, amount_paise, voided_at FROM bounded_transactions WHERE kind = 'transfer'
), account_totals AS (
  SELECT account_id, sum(signed_paise) FILTER (WHERE voided_at IS NULL) AS balance_delta
  FROM account_legs GROUP BY account_id
)
SELECT $1::uuid AS "workspaceId",
  (SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', a.id, 'name', a.name, 'kind', a.kind, 'currency', a.currency,
    'openingPaise', a.opening_paise::text, 'balancePaise', (a.opening_paise + COALESCE(l.balance_delta, 0))::text,
    'archivedAt', to_char(a.archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'version', a.version, 'hasHistory', l.account_id IS NOT NULL
  ) ORDER BY a.id), '[]'::jsonb) FROM bounded_accounts a
  LEFT JOIN account_totals l ON l.account_id = a.id) AS accounts,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', c.id, 'name', c.name, 'kind', c.kind,
    'archivedAt', to_char(c.archived_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'version', c.version
  ) ORDER BY c.id), '[]'::jsonb) FROM bounded_categories c) AS categories,
  (SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', t.id, 'kind', t.kind, 'accountId', t.account_id, 'destinationId', t.destination_id,
    'categoryId', t.category_id, 'accountName', a.name, 'destinationName', d.name, 'categoryName', c.name,
    'amountPaise', t.amount_paise::text, 'notes', t.notes, 'version', t.version,
    'occurredAt', to_char(t.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'voidedAt', to_char(t.voided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  ) ORDER BY t.occurred_at DESC, t.id DESC), '[]'::jsonb)
  FROM bounded_transactions t
  LEFT JOIN bounded_accounts a ON a.id = t.account_id
  LEFT JOIN bounded_accounts d ON d.id = t.destination_id
  LEFT JOIN bounded_categories c ON c.id = t.category_id) AS transactions`;

const timestamp = z.string().refine(validLedgerDate).transform(value => new Date(value).toISOString());
const integerText = z.string().regex(/^(?:0|-?[1-9][0-9]*)(?![\s\S])/);
const openingPaise = integerText.max(17).pipe(z.string().refine(value => {
  const amount = BigInt(value);
  return amount >= -MAX_PAISE && amount <= MAX_PAISE;
}));
const amountPaise = integerText.max(16).pipe(z.string().refine(value => {
  const amount = BigInt(value);
  return amount > 0n && amount <= MAX_PAISE;
}));
const version = z.number().int().min(1).max(2147483647);
const name = z.string().min(1).max(80);
const rowId = identifier.transform(value => value.toLowerCase());
const account = z.strictObject({
  id: rowId, kind: z.enum(accountKinds), currency: z.literal('INR'), name,
  openingPaise, balancePaise: integerText.max(21), archivedAt: timestamp.nullable(), version, hasHistory: z.boolean(),
});
const category = z.strictObject({ id: rowId, name, kind: z.enum(directions), archivedAt: timestamp.nullable(), version });
const transaction = z.strictObject({
  id: rowId, kind: z.enum(transactionKinds), accountId: rowId, destinationId: rowId.nullable(),
  categoryId: rowId.nullable(), accountName: name, destinationName: name.nullable(), categoryName: name.nullable(),
  amountPaise, notes: z.string().max(500).refine(value => !value.includes('\0')), version,
  occurredAt: timestamp, voidedAt: timestamp.nullable(),
});
const envelope = z.strictObject({
  workspaceId: identifier, accounts: z.array(z.unknown()), categories: z.array(z.unknown()), transactions: z.array(z.unknown()),
});
const payload = z.object({ accounts: z.array(account), categories: z.array(category), transactions: z.array(transaction) });
const validLimit = (value: number, cap: number) => Number.isSafeInteger(value) && value >= 1 && value <= cap;

/** One statement snapshot for an already authorized scope. Concurrent mutations
 * after the statement still require a protocol shared by all writers.
 */
export const loadBoundedImportSnapshot: LoadBoundedImportSnapshot = async (client, scope, bounds) => {
  const workspace = identifier.safeParse(scope.workspaceId);
  if (!workspace.success || !validLimit(bounds.accounts, maximum.accounts) || !validLimit(bounds.categories, maximum.categories)
    || !validLimit(bounds.transactions, maximum.transactions)) return incomplete;

  const result = await client.query(selectSnapshot, [
    workspace.data, bounds.accounts + 1, bounds.categories + 1, bounds.transactions + 1,
  ]);
  if (result.rows.length !== 1) return incomplete;
  const raw = envelope.safeParse(result.rows[0]);
  if (!raw.success || raw.data.workspaceId !== workspace.data.toLowerCase()
    || raw.data.accounts.length > bounds.accounts || raw.data.categories.length > bounds.categories
    || raw.data.transactions.length > bounds.transactions) return incomplete;

  const parsed = payload.safeParse(raw.data);
  if (!parsed.success) return incomplete;
  const { accounts, categories, transactions } = parsed.data;
  const accountById = new Map(accounts.map(row => [row.id, row]));
  const categoryById = new Map(categories.map(row => [row.id, row]));
  if (accountById.size !== accounts.length || categoryById.size !== categories.length
    || new Set(transactions.map(row => row.id)).size !== transactions.length) return incomplete;

  for (const row of transactions) {
    if (accountById.get(row.accountId)?.name !== row.accountName) return incomplete;
    if (row.kind === 'transfer') {
      if (row.categoryId !== null || row.categoryName !== null || row.destinationId === null
        || row.accountId === row.destinationId || accountById.get(row.destinationId)?.name !== row.destinationName) return incomplete;
    } else {
      const assigned = row.categoryId === null ? undefined : categoryById.get(row.categoryId);
      if (row.destinationId !== null || row.destinationName !== null
        || assigned?.kind !== row.kind || assigned.name !== row.categoryName) return incomplete;
    }
  }
  return { complete: true, workspaceId: scope.workspaceId, references: { accounts, categories }, transactions };
};
