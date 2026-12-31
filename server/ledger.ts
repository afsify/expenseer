import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Dashboard, Page, Transaction, TransactionInput, TransactionKind } from '../shared/contracts.ts';
import { monthBounds, parseRupees } from '../shared/money.ts';
import { inTransaction } from './db.ts';
import { HttpError, conflict, missing } from './error.ts';
import { accounts, requireVersion } from './model.ts';
import type { Reader } from './model.ts';

type Posting = Omit<TransactionInput, 'amount'> & { amountPaise: string };
export type HistoryFilters = {
  accountId?: string; categoryId?: string; kind?: TransactionKind; from?: string; to?: string;
  search?: string; includeVoided?: boolean; limit: number; cursor?: { at: string; id: string };
};

const selectTransactions = `SELECT t.id, t.kind, t.account_id AS "accountId", t.destination_id AS "destinationId",
    t.category_id AS "categoryId", source.name AS "accountName", destination.name AS "destinationName",
    c.name AS "categoryName", t.amount_paise::text AS "amountPaise", t.occurred_at AS "occurredAt",
    t.notes, t.voided_at AS "voidedAt", t.version
  FROM transactions t JOIN accounts source ON source.workspace_id = t.workspace_id AND source.id = t.account_id
  LEFT JOIN accounts destination ON destination.workspace_id = t.workspace_id AND destination.id = t.destination_id
  LEFT JOIN categories c ON c.workspace_id = t.workspace_id AND c.id = t.category_id WHERE t.workspace_id = $1`;

export async function transaction(reader: Reader, workspaceId: string, id: string): Promise<Transaction> {
  return (await reader.query<Transaction>(selectTransactions + ' AND t.id = $2', [workspaceId, id])).rows[0] ?? missing('Transaction');
}

export async function history(reader: Reader, workspaceId: string, filters: HistoryFilters): Promise<Page<Transaction>> {
  const rows = (await reader.query<Transaction>(selectTransactions + `
    AND ($2::uuid IS NULL OR t.account_id = $2 OR t.destination_id = $2)
    AND ($3::uuid IS NULL OR t.category_id = $3)
    AND ($4::text IS NULL OR t.kind = $4)
    AND ($5::timestamptz IS NULL OR t.occurred_at >= $5)
    AND ($6::timestamptz IS NULL OR t.occurred_at < $6)
    AND ($7::text IS NULL OR strpos(lower(concat_ws(' ', t.notes, source.name, destination.name, c.name)), lower($7)) > 0)
    AND ($8::boolean OR t.voided_at IS NULL)
    AND ($9::timestamptz IS NULL OR (t.occurred_at, t.id) < ($9, $10::uuid))
    ORDER BY t.occurred_at DESC, t.id DESC LIMIT $11`, [
    workspaceId, filters.accountId, filters.categoryId, filters.kind, filters.from, filters.to, filters.search,
    filters.includeVoided ?? false, filters.cursor?.at, filters.cursor?.id, filters.limit + 1,
  ])).rows;
  const items = rows.slice(0, filters.limit);
  const last = items.at(-1);
  const nextCursor = rows.length > filters.limit && last
    ? Buffer.from(JSON.stringify({ at: last.occurredAt, id: last.id })).toString('base64url') : null;
  return { items, nextCursor };
}

function asPosting(input: TransactionInput): Posting {
  const { amount, ...rest } = input;
  return { ...rest, amountPaise: parseRupees(amount).toString() };
}

async function checkAccounts(client: PoolClient, workspaceId: string, ids: string[], allowArchived: boolean) {
  const distinctIds = [...new Set(ids)];
  const locked = (await client.query<{ currency: string; archived_at: Date | null }>(`SELECT currency, archived_at
    FROM accounts WHERE workspace_id = $1 AND id = ANY($2::uuid[]) ORDER BY id FOR UPDATE`, [workspaceId, distinctIds])).rows;
  if (locked.length !== distinctIds.length) missing('Account');
  if (new Set(locked.map(item => item.currency)).size !== 1) {
    throw new HttpError(400, 'currency_mismatch', 'Both accounts must use the same currency.');
  }
  if (!allowArchived && locked.some(item => item.archived_at)) conflict('archived_account', 'Restore the archived account before changing its balance.');
}

function accountIds(value: { accountId: string; destinationId?: string | null }) {
  return value.destinationId ? [value.accountId, value.destinationId] : [value.accountId];
}

async function checkPosting(client: PoolClient, workspaceId: string, posting: Posting, current?: Transaction) {
  const changesBalance = !current || current.kind !== posting.kind || current.amountPaise !== posting.amountPaise
    || current.accountId !== posting.accountId || current.destinationId !== (posting.destinationId ?? null);
  const ids = current ? [...accountIds(posting), ...accountIds(current)] : accountIds(posting);
  await checkAccounts(client, workspaceId, ids, !changesBalance);
  if (posting.categoryId) {
    const category = (await client.query<{ kind: string; archived_at: Date | null }>(`SELECT kind, archived_at
      FROM categories WHERE workspace_id = $1 AND id = $2 FOR UPDATE`, [workspaceId, posting.categoryId])).rows[0];
    if (!category) missing('Category');
    if (category.kind !== posting.kind) throw new HttpError(400, 'category_type', 'Choose a category that matches the transaction type.');
    if (category.archived_at && current?.categoryId !== posting.categoryId) {
      conflict('archived_category', 'Choose an active category for this transaction.');
    }
  }
}

export async function createTransaction(client: PoolClient, workspaceId: string, input: TransactionInput) {
  const posting = asPosting(input);
  const id = randomUUID();
  await checkPosting(client, workspaceId, posting);
  await client.query(`INSERT INTO transactions
    (workspace_id, id, kind, account_id, destination_id, category_id, amount_paise, occurred_at, notes)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
  [workspaceId, id, posting.kind, posting.accountId, posting.destinationId, posting.categoryId,
    posting.amountPaise, posting.occurredAt, posting.notes]);
  return transaction(client, workspaceId, id);
}

async function lockTransaction(client: PoolClient, workspaceId: string, id: string, version: number) {
  const locked = await client.query('SELECT id FROM transactions WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [workspaceId, id]);
  if (!locked.rowCount) missing('Transaction');
  const current = await transaction(client, workspaceId, id);
  requireVersion(current, version);
  if (current.voidedAt) conflict('already_voided', 'This transaction is already voided.');
  return current;
}

export async function updateTransaction(client: PoolClient, workspaceId: string, id: string, version: number, input: TransactionInput, protectFixtureSplits = false) {
  const current = await lockTransaction(client, workspaceId, id, version);
  const posting = asPosting(input);
  if (protectFixtureSplits) {
    const incompatible = await client.query(`SELECT 1 FROM expense_category_splits s
      JOIN transactions t ON t.workspace_id = s.workspace_id AND t.id = s.transaction_id
      WHERE s.workspace_id = $1 AND s.transaction_id = $2
        AND (t.kind, t.account_id, t.destination_id, t.category_id, t.amount_paise, t.occurred_at)
          IS DISTINCT FROM ($3::text, $4::uuid, $5::uuid, $6::uuid, $7::bigint, $8::timestamptz)`,
    [workspaceId, id, posting.kind, posting.accountId, posting.destinationId ?? null,
      posting.categoryId ?? null, posting.amountPaise, posting.occurredAt]);
    if (incompatible.rows.length) {
      conflict('expense_split_clear_required', 'Clear this expense’s category split before changing the posting, then reapply it.');
    }
  }
  await checkPosting(client, workspaceId, posting, current);
  await client.query(`UPDATE transactions SET kind = $3, account_id = $4, destination_id = $5, category_id = $6,
    amount_paise = $7, occurred_at = $8, notes = $9, version = version + 1 WHERE workspace_id = $1 AND id = $2`,
  [workspaceId, id, posting.kind, posting.accountId, posting.destinationId, posting.categoryId,
    posting.amountPaise, posting.occurredAt, posting.notes]);
  return transaction(client, workspaceId, id);
}

export async function voidTransaction(client: PoolClient, workspaceId: string, id: string, version: number) {
  const current = await lockTransaction(client, workspaceId, id, version);
  await checkAccounts(client, workspaceId, accountIds(current), false);
  await client.query(`UPDATE transactions SET voided_at = now(), version = version + 1
    WHERE workspace_id = $1 AND id = $2`, [workspaceId, id]);
  return transaction(client, workspaceId, id);
}

export async function dashboard(pool: Pool, workspaceId: string, month: string): Promise<Dashboard> {
  const { start, end } = monthBounds(month);
  return inTransaction(pool, async client => {
    const accountRows = await accounts(client, workspaceId);
    let assets = 0n;
    let liabilities = 0n;
    for (const row of accountRows) {
      const balance = BigInt(row.balancePaise);
      if (balance < 0n) liabilities -= balance;
      else assets += balance;
    }
    const totals = (await client.query<{ incomePaise: string; expensesPaise: string }>(`SELECT
        coalesce(sum(amount_paise) FILTER (WHERE kind = 'income'), 0)::text AS "incomePaise",
        coalesce(sum(amount_paise) FILTER (WHERE kind = 'expense'), 0)::text AS "expensesPaise"
      FROM transactions WHERE workspace_id = $1 AND voided_at IS NULL AND occurred_at >= $2 AND occurred_at < $3`,
    [workspaceId, start, end])).rows[0];
    const recent = await history(client, workspaceId, { limit: 5 });
    return {
      month, assetsPaise: assets.toString(), liabilitiesPaise: liabilities.toString(),
      netBalancePaise: (assets - liabilities).toString(), ...totals,
      netFlowPaise: (BigInt(totals.incomePaise) - BigInt(totals.expensesPaise)).toString(),
      accounts: accountRows, recent: recent.items,
    };
  }, true);
}