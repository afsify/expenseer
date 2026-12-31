import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { transactionKinds } from '../../shared/contracts.ts';
import { historyFilterParams } from '../../shared/history-filter-form.ts';
import type { HistoryFilterForm, SavedHistoryFilter } from '../../shared/history-filter-form.ts';
import { validReminderDate } from '../../shared/recurring-reminders.ts';
import { inTransaction } from '../db.ts';
import { check, conflict, missing } from '../error.ts';
import { requireVersion } from '../model.ts';
import type { Scope } from '../model.ts';
import { historyFilters, identifier } from '../validation.ts';

const cap = 10;
const version = z.number().int().min(1).max(2147483647);
const name = z.string().trim().min(1).max(60).refine(value => [...value].every(character => {
  const code = character.charCodeAt(0);
  return code >= 32 && (code < 127 || code > 159);
}), 'Enter a name without control characters.');
const date = z.string().refine(validReminderDate, 'Choose an IST date from 2000 through 2099.');
export const savedHistoryFilters = z.strictObject({
  accountId: identifier.optional(), categoryId: identifier.optional(), kind: z.enum(transactionKinds).optional(),
  search: z.string().trim().min(1).max(120).refine(value => !value.includes('\0')).optional(),
  includeVoided: z.boolean().optional(), from: date.optional(), to: date.optional(),
}).refine(value => !value.from || !value.to || value.from <= value.to, 'The last date must be on or after the first date.');

export const savedFilterCreate = z.strictObject({ name, filters: savedHistoryFilters });
export const savedFilterChange = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('rename'), name, version }),
  z.strictObject({ action: z.literal('remove'), version, confirm: z.literal(true) }),
]);

async function validateReferences(client: PoolClient, scope: Scope, filters: HistoryFilterForm) {
  historyFilters(Object.fromEntries(historyFilterParams(filters)));
  if (!filters.accountId && !filters.categoryId) return;
  const { rows: [refs] } = await client.query<{ account_ok: boolean; category_ok: boolean }>(`SELECT
    ($2::uuid IS NULL OR EXISTS (SELECT 1 FROM accounts WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL)) AS account_ok,
    ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM categories WHERE workspace_id = $1 AND id = $3 AND archived_at IS NULL)) AS category_ok`,
  [scope.workspaceId, filters.accountId ?? null, filters.categoryId ?? null]);
  if (!refs?.account_ok || !refs.category_ok) conflict('saved_filter_reference', 'This filter uses an account or category that is unavailable or archived.');
}

export async function readSavedFilters(pool: Pool, scope: Scope) {
  const { rows } = await pool.query<SavedHistoryFilter>(`SELECT id, name, version FROM saved_history_filters
    WHERE workspace_id = $1 AND user_id = $2 ORDER BY lower(name), id LIMIT $3`, [scope.workspaceId, scope.userId, cap + 1]);
  if (rows.length > cap) conflict('saved_filter_limit', 'There are too many saved filters to display completely.');
  return { items: rows };
}

export async function readSavedFilterForApply(pool: Pool, scope: Scope, id: string) {
  return inTransaction(pool, async client => {
    const { rows: [row] } = await client.query<{ filters: unknown }>(`SELECT filters FROM saved_history_filters
      WHERE workspace_id = $1 AND user_id = $2 AND id = $3`, [scope.workspaceId, scope.userId, id]);
    if (!row) missing('Saved filter');
    const filters = check(savedHistoryFilters, row.filters);
    await validateReferences(client, scope, filters);
    return { filters };
  }, true);
}

export async function createSavedFilter(client: PoolClient, scope: Scope, input: z.infer<typeof savedFilterCreate>) {
  await validateReferences(client, scope, input.filters);
  const identity = [scope.workspaceId, scope.userId];
  const { rows: [total] } = await client.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM saved_history_filters WHERE workspace_id = $1 AND user_id = $2', identity);
  if (total.count >= cap) conflict('saved_filter_limit', 'Remove a filter before saving another. The limit is 10.');
  const { rows: [result] } = await client.query<SavedHistoryFilter>(`INSERT INTO saved_history_filters
    (workspace_id, user_id, id, name, filters) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id, name, version`,
  [...identity, randomUUID(), input.name, JSON.stringify(input.filters)]);
  if (!result) conflict('saved_filter_name', 'A saved filter already uses that name.');
  return result;
}

export async function changeSavedFilter(client: PoolClient, scope: Scope, id: string, input: z.infer<typeof savedFilterChange>) {
  const key = [scope.workspaceId, scope.userId, id];
  const { rows: [current] } = await client.query<{ version: number }>(`SELECT version FROM saved_history_filters
    WHERE workspace_id = $1 AND user_id = $2 AND id = $3 FOR UPDATE`, key);
  if (!current) missing('Saved filter');
  requireVersion(current, input.version);
  if (input.action === 'remove') {
    await client.query('DELETE FROM saved_history_filters WHERE workspace_id = $1 AND user_id = $2 AND id = $3', key);
    return { id, removed: true };
  }
  if (current.version === 2147483647) conflict('saved_filter_version_limit', 'This filter cannot accept another revision. Remove it to start again.');
  const { rows: [result] } = await client.query<SavedHistoryFilter>(`UPDATE saved_history_filters AS target
    SET name = $4, version = version + 1 WHERE workspace_id = $1 AND user_id = $2 AND id = $3 AND NOT EXISTS (
      SELECT 1 FROM saved_history_filters other WHERE other.workspace_id = $1 AND other.user_id = $2
        AND other.id <> target.id AND lower(other.name) = lower($4)) RETURNING id, name, version`, [...key, input.name]);
  if (!result) conflict('saved_filter_name', 'A saved filter already uses that name.');
  return result;
}
