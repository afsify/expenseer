import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { parseRupees } from '../../shared/money.ts';
import { nextMonthlyReminder, validReminderDate } from '../../shared/recurring-reminders.ts';
import type { RecurringReminder } from '../../shared/recurring-reminders.ts';
import { conflict, missing } from '../error.ts';
import { requireVersion } from '../model.ts';

const cap = 100;
const version = z.number().int().min(1).max(2147483647);
function plainText(max: number) {
  return z.string().max(max).refine(value => [...value].every(character => {
    const code = character.charCodeAt(0);
    return code >= 32 && (code < 127 || code > 159);
  }), 'Enter text without control characters.').transform(value => value.trim());
}

const date = z.string().refine(validReminderDate, 'Enter a valid date from 2000 through 2099.');
export const reminderInput = z.strictObject({
  title: plainText(80).pipe(z.string().min(1)),
  amount: z.string().max(17).refine(value => {
    try { return parseRupees(value) > 0n; } catch { return false; }
  }, 'Enter a positive INR amount with up to two decimal places.'),
  firstDueDate: date,
  note: plainText(300).default(''),
});
export const reminderComplete = z.strictObject({ version, dueDate: date });
export const reminderArchive = z.strictObject({ version, confirm: z.literal(true) });

type Draft = z.infer<typeof reminderInput>;
const fields = `id, title, amount_paise::text AS "amountPaise", note, anchor_day AS "anchorDay",
  to_char(next_due_date, 'YYYY-MM-DD') AS "nextDueDate",
  to_char(last_completed_due_date, 'YYYY-MM-DD') AS "lastCompletedDueDate", archived_at IS NOT NULL AS archived, version`;

export async function readReminders(pool: Pool, workspaceId: string) {
  const { rows } = await pool.query<RecurringReminder>(`SELECT ${fields} FROM recurring_reminders WHERE workspace_id = $1
    ORDER BY archived_at NULLS FIRST, next_due_date, id LIMIT $2`, [workspaceId, cap + 1]);
  if (rows.length > cap) conflict('reminder_limit', 'This workspace has too many reminders to display completely.');
  return { items: rows };
}

export async function createReminder(client: PoolClient, workspaceId: string, draft: Draft) {
  // The enclosing command already holds the workspace mutation lock.
  const { rows: [total] } = await client.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM recurring_reminders WHERE workspace_id = $1', [workspaceId]);
  if (total.count >= cap) conflict('reminder_limit', 'This workspace has reached its 100-series limit, including archived reminders.');
  const { rows: [row] } = await client.query<RecurringReminder>(`INSERT INTO recurring_reminders
    (workspace_id, id, title, amount_paise, note, anchor_day, next_due_date)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING ${fields}`,
  [workspaceId, randomUUID(), draft.title, parseRupees(draft.amount).toString(), draft.note,
    Number(draft.firstDueDate.slice(-2)), draft.firstDueDate]);
  return row;
}

async function requireActive(client: PoolClient, workspaceId: string, id: string, expected: number) {
  const { rows: [current] } = await client.query<RecurringReminder>(
    `SELECT ${fields} FROM recurring_reminders WHERE workspace_id = $1 AND id = $2 FOR UPDATE`, [workspaceId, id]);
  if (!current) missing('Recurring reminder');
  if (current.archived) conflict('reminder_archived', 'Archived reminders are read-only.');
  requireVersion(current, expected);
  if (current.version === 2147483647) conflict('reminder_version_limit', 'This series cannot accept another revision.');
  return current;
}

export async function completeReminder(client: PoolClient, workspaceId: string, id: string, input: z.infer<typeof reminderComplete>) {
  const current = await requireActive(client, workspaceId, id, input.version);
  if (current.nextDueDate !== input.dueDate) conflict('stale_version', 'This occurrence changed. Refresh before trying again.');
  const nextDueDate = nextMonthlyReminder(current.nextDueDate, current.anchorDay);
  if (!nextDueDate) conflict('reminder_date_limit', 'The next month is outside the supported calendar. Archive this reminder instead.');
  const { rows: [row] } = await client.query<RecurringReminder>(`UPDATE recurring_reminders
    SET last_completed_due_date = next_due_date, next_due_date = $4, version = version + 1
    WHERE workspace_id = $1 AND id = $2 AND version = $3 AND archived_at IS NULL RETURNING ${fields}`,
  [workspaceId, id, input.version, nextDueDate]);
  if (!row) conflict('stale_version', 'This reminder changed. Refresh before trying again.');
  return row;
}

export async function archiveReminder(client: PoolClient, workspaceId: string, id: string, version: number) {
  await requireActive(client, workspaceId, id, version);
  const { rows: [row] } = await client.query<RecurringReminder>(`UPDATE recurring_reminders
    SET archived_at = now(), version = version + 1
    WHERE workspace_id = $1 AND id = $2 AND version = $3 AND archived_at IS NULL RETURNING ${fields}`,
  [workspaceId, id, version]);
  if (!row) conflict('stale_version', 'This reminder changed. Refresh before trying again.');
  return row;
}
