import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Account, AccountKind, Category, Direction } from '../shared/contracts.ts';
import { parseRupees } from '../shared/money.ts';
import { inTransaction } from './db.ts';
import { conflict, missing } from './error.ts';
import { sha256 } from './security.ts';
import { requireLegacyMutationCurrencyAdmission } from './m4/legacy-mutation-admission.ts';

export type Reader = Pool | PoolClient;
export type Scope = { workspaceId: string; userId: string };
type Command = { scope: Scope; operation: string; key: string; payload: unknown };

export async function runCommand<T>(pool: Pool, command: Command, execute: (client: PoolClient) => Promise<T>) {
  const { scope, operation, key, payload } = command;
  const identity = [scope.workspaceId, scope.userId, operation, key];
  const requestHash = sha256(JSON.stringify(payload));
  return inTransaction(pool, async client => {
    // Take the snapshot after obtaining the lock, even if the server default differs.
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:workspace-mutation:v1:' || ($1::uuid)::text, 0))",
      [scope.workspaceId]);
    const insert = await client.query(`INSERT INTO idempotency_keys (workspace_id, user_id, operation, key, request_hash)
      VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`, [...identity, requestHash]);
    if (!insert.rowCount) {
      const existing = (await client.query<{ request_hash: string; response: T }>(`SELECT request_hash, response
        FROM idempotency_keys WHERE workspace_id = $1 AND user_id = $2 AND operation = $3 AND key = $4`, identity)).rows[0];
      if (existing.request_hash !== requestHash) {
        conflict('idempotency_mismatch', 'This request key already belongs to a different submission.');
      }
      return existing.response;
    }
    const result = await execute(client);
    await requireLegacyMutationCurrencyAdmission(client,scope);
    const snapshot = JSON.stringify(result);
    await client.query(`UPDATE idempotency_keys SET response = $5
      WHERE workspace_id = $1 AND user_id = $2 AND operation = $3 AND key = $4`, [...identity, snapshot]);
    return JSON.parse(snapshot) as T;
  });
}

export function requireVersion(current: { version: number }, version: number) {
  if (current.version !== version) conflict('stale_version', 'This record changed. Reload it before submitting again.');
}

type AccountInput = { name: string; kind: AccountKind; opening: string };
type AccountPatch = { version: number; name?: string; kind?: AccountKind; opening?: string; archived?: boolean };
type CategoryPatch = { version: number; name?: string; archived?: boolean };

const selectAccounts = `SELECT a.id, a.name, a.kind, a.currency, a.opening_paise::text AS "openingPaise",
    (a.opening_paise + coalesce(p.total, 0))::text AS "balancePaise", a.archived_at AS "archivedAt", a.version,
    EXISTS (SELECT 1 FROM transactions t WHERE t.workspace_id = a.workspace_id
      AND (t.account_id = a.id OR t.destination_id = a.id)) AS "hasHistory"
  FROM accounts a LEFT JOIN (
    SELECT account_id, sum(signed_paise) AS total FROM ledger_entries WHERE workspace_id = $1 GROUP BY account_id
  ) p ON p.account_id = a.id WHERE a.workspace_id = $1`;
const categoryFields = 'id, name, kind, archived_at AS "archivedAt", version';

export async function accounts(reader: Reader, workspaceId: string) {
  return (await reader.query<Account>(selectAccounts + ' ORDER BY archived_at NULLS FIRST, lower(name), id', [workspaceId])).rows;
}

export async function account(reader: Reader, workspaceId: string, id: string): Promise<Account> {
  return (await reader.query<Account>(selectAccounts + ' AND a.id = $2', [workspaceId, id])).rows[0] ?? missing('Account');
}

export async function createAccount(client: PoolClient, workspaceId: string, input: AccountInput) {
  const id = randomUUID();
  await client.query(`INSERT INTO accounts (workspace_id, id, name, kind, opening_paise)
    VALUES ($1, $2, $3, $4, $5)`, [workspaceId, id, input.name, input.kind, parseRupees(input.opening).toString()]);
  return account(client, workspaceId, id);
}

export async function updateAccount(client: PoolClient, workspaceId: string, id: string, patch: AccountPatch) {
  const locked = await client.query('SELECT id FROM accounts WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [workspaceId, id]);
  if (!locked.rowCount) missing('Account');
  const current = await account(client, workspaceId, id);
  requireVersion(current, patch.version);
  const opening = patch.opening === undefined ? current.openingPaise : parseRupees(patch.opening).toString();
  const kind = patch.kind ?? current.kind;
  if ((current.hasHistory || current.archivedAt) && (opening !== current.openingPaise || kind !== current.kind)) {
    conflict('account_financial_fields_locked', 'An account with history or an archived account cannot change its type or opening balance.');
  }
  await client.query(`UPDATE accounts SET name = $3, kind = $4, opening_paise = $5,
    archived_at = CASE WHEN $6::boolean IS NULL THEN archived_at WHEN $6 THEN coalesce(archived_at, now()) ELSE NULL END,
    version = version + 1 WHERE workspace_id = $1 AND id = $2`,
  [workspaceId, id, patch.name ?? current.name, kind, opening, patch.archived]);
  return account(client, workspaceId, id);
}

export async function categories(reader: Reader, workspaceId: string) {
  return (await reader.query<Category>(`SELECT ${categoryFields} FROM categories
    WHERE workspace_id = $1 ORDER BY kind, archived_at NULLS FIRST, lower(name), id`, [workspaceId])).rows;
}

export async function createCategory(client: PoolClient, workspaceId: string, input: { name: string; kind: Direction }) {
  return (await client.query<Category>(`INSERT INTO categories (workspace_id, id, name, kind) VALUES ($1, $2, $3, $4)
    RETURNING ${categoryFields}`, [workspaceId, randomUUID(), input.name, input.kind])).rows[0];
}

export async function updateCategory(client: PoolClient, workspaceId: string, id: string, patch: CategoryPatch) {
  const result = await client.query<{ version: number }>(
    'SELECT version FROM categories WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [workspaceId, id],
  );
  requireVersion(result.rows[0] ?? missing('Category'), patch.version);
  return (await client.query<Category>(`UPDATE categories SET name = coalesce($3, name),
    archived_at = CASE WHEN $4::boolean IS NULL THEN archived_at WHEN $4 THEN coalesce(archived_at, now()) ELSE NULL END,
    version = version + 1 WHERE workspace_id = $1 AND id = $2 RETURNING ${categoryFields}`,
  [workspaceId, id, patch.name, patch.archived])).rows[0];
}
