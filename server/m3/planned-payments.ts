import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { parseRupees, validLedgerDate } from '../../shared/money.ts';
import type { PlannedPayment } from '../../shared/planned-payments.ts';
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
export const plannedPaymentInput = z.strictObject({
  title: plainText(80).pipe(z.string().min(1)),
  amount: z.string().max(17).refine(value => {
    try { return parseRupees(value) > 0n; } catch { return false; }
  }, 'Enter a positive INR amount with up to two decimal places.'),
  dueDate: z.string().length(10).regex(/^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/)
    .refine(value => validLedgerDate(value + 'T00:00:00+05:30'), 'Enter a valid due date.'),
  note: plainText(300).default(''),
});
export const plannedPaymentEdit = plannedPaymentInput.extend({ version });
export const plannedPaymentClose = z.strictObject({ version, status: z.enum(['completed', 'cancelled']) });

type Draft = z.infer<typeof plannedPaymentInput>;
const fields = `id, title, amount_paise::text AS "amountPaise", to_char(due_date, 'YYYY-MM-DD') AS "dueDate",
  note, status, version`;

export async function readPlannedPayments(pool: Pool, workspaceId: string) {
  const { rows } = await pool.query<PlannedPayment>(`SELECT ${fields} FROM planned_payments WHERE workspace_id = $1
    ORDER BY (status = 'planned') DESC, due_date, id LIMIT $2`, [workspaceId, cap + 1]);
  if (rows.length > cap) conflict('plan_limit', 'This workspace has too many planned payments to display completely.');
  return { items: rows };
}

function values(draft: Draft) {
  return [draft.title, parseRupees(draft.amount).toString(), draft.dueDate, draft.note];
}

export async function createPlannedPayment(client: PoolClient, workspaceId: string, draft: Draft) {
  // The enclosing command already holds the workspace mutation lock.
  const { rows: [total] } = await client.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM planned_payments WHERE workspace_id = $1', [workspaceId]);
  if (total.count >= cap) conflict('plan_limit', 'This workspace has reached its 100-item limit, including past items.');
  const { rows: [row] } = await client.query<PlannedPayment>(`INSERT INTO planned_payments
    (workspace_id, id, title, amount_paise, due_date, note) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${fields}`,
  [workspaceId, randomUUID(), ...values(draft)]);
  return row;
}

async function requireOpen(client: PoolClient, workspaceId: string, id: string, expected: number) {
  const { rows: [current] } = await client.query<Pick<PlannedPayment, 'status' | 'version'>>(
    'SELECT status, version FROM planned_payments WHERE workspace_id = $1 AND id = $2 FOR UPDATE', [workspaceId, id]);
  if (!current) missing('Planned payment');
  if (current.status !== 'planned') conflict('plan_closed', 'Completed or cancelled plans are read-only.');
  requireVersion(current, expected);
  if (current.version === 2147483647) conflict('plan_version_limit', 'This plan cannot accept another revision.');
}

export async function updatePlannedPayment(client: PoolClient, workspaceId: string, id: string, input: z.infer<typeof plannedPaymentEdit>) {
  await requireOpen(client, workspaceId, id, input.version);
  const { rows: [row] } = await client.query<PlannedPayment>(`UPDATE planned_payments
    SET title = $4, amount_paise = $5, due_date = $6, note = $7, version = version + 1
    WHERE workspace_id = $1 AND id = $2 AND version = $3 AND status = 'planned' RETURNING ${fields}`,
  [workspaceId, id, input.version, ...values(input)]);
  if (!row) conflict('stale_version', 'This plan changed. Refresh before trying again.');
  return row;
}

export async function closePlannedPayment(client: PoolClient, workspaceId: string, id: string, input: z.infer<typeof plannedPaymentClose>) {
  await requireOpen(client, workspaceId, id, input.version);
  const { rows: [row] } = await client.query<PlannedPayment>(`UPDATE planned_payments SET status = $4, version = version + 1
    WHERE workspace_id = $1 AND id = $2 AND version = $3 AND status = 'planned' RETURNING ${fields}`,
  [workspaceId, id, input.version, input.status]);
  if (!row) conflict('stale_version', 'This plan changed. Refresh before trying again.');
  return row;
}
