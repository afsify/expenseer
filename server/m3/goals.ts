import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { parseRupees, validLedgerDate } from '../../shared/money.ts';
import { conflict, missing } from '../error.ts';
import { requireVersion } from '../model.ts';

const goalCap = 100;
const version = z.number().int().min(1).max(2147483647);
const title = z.string().max(80).refine(value => [...value].every(character => {
  const code = character.charCodeAt(0);
  return code >= 32 && (code < 127 || code > 159);
}), 'Enter a title without control characters.').pipe(z.string().trim().min(1));
const amount = (positive: boolean) => z.string().max(17).refine(value => {
  try { return parseRupees(value) >= (positive ? 1n : 0n); } catch { return false; }
}, positive ? 'Enter a positive target amount in INR.' : 'Enter a nonnegative manually saved amount in INR.');
const date = z.string().length(10).regex(/^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/)
  .refine(value => validLedgerDate(value + 'T00:00:00+05:30'), 'Enter a valid target date.');
export const goalInput = z.strictObject({
  title, target: amount(true), saved: amount(false), targetDate: date.nullable().default(null),
});
export const goalEdit = goalInput.extend({ version });
export const goalArchive = z.strictObject({ version, confirm: z.literal(true) });
type Input = z.infer<typeof goalInput>;

type Goal = { id: string; title: string; targetPaise: string; savedPaise: string; targetDate: string | null;
  archived: boolean; version: number };
const fields = `id, title, target_paise::text AS "targetPaise", saved_paise::text AS "savedPaise",
  to_char(target_date, 'YYYY-MM-DD') AS "targetDate", archived_at IS NOT NULL AS archived, version`;

export function goalProgress(goal: Goal) {
  const difference = BigInt(goal.targetPaise) - BigInt(goal.savedPaise);
  return { ...goal, remainingPaise: (difference > 0n ? difference : 0n).toString(), reached: difference <= 0n };
}

export async function readGoals(pool: Pool, workspaceId: string) {
  const { rows } = await pool.query<Goal>(`SELECT ${fields} FROM savings_goals
    WHERE workspace_id = $1 ORDER BY archived_at NULLS FIRST, lower(title), id LIMIT $2`, [workspaceId, goalCap + 1]);
  if (rows.length > goalCap) conflict('goal_limit', 'This workspace has too many goals to display completely.');
  return { items: rows.map(goalProgress) };
}

function goalValues(input: Input) {
  return [input.title, parseRupees(input.target).toString(), parseRupees(input.saved).toString(), input.targetDate];
}

export async function createGoal(client: PoolClient, workspaceId: string, input: Input) {
  // The command has already acquired the workspace mutation lock, so concurrent creates share this cap.
  const { rows: [total] } = await client.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM savings_goals WHERE workspace_id = $1', [workspaceId]);
  if (total.count >= goalCap) conflict('goal_limit', 'This workspace has reached its 100-goal limit, including archived goals.');
  const { rows: [goal] } = await client.query<Goal>(`INSERT INTO savings_goals
    (workspace_id, id, title, target_paise, saved_paise, target_date) VALUES ($1,$2,$3,$4,$5,$6)
    RETURNING ${fields}`, [workspaceId, randomUUID(), ...goalValues(input)]);
  return goalProgress(goal);
}

async function editableGoal(client: PoolClient, workspaceId: string, id: string, version: number) {
  const { rows: [current] } = await client.query<Pick<Goal, 'archived' | 'version'>>(
    'SELECT archived_at IS NOT NULL AS archived, version FROM savings_goals WHERE workspace_id = $1 AND id = $2 FOR UPDATE',
    [workspaceId, id]);
  if (!current) missing('Savings goal');
  if (current.archived) conflict('archived_goal', 'Archived savings goals are read-only.');
  requireVersion(current, version);
  if (current.version === 2147483647) conflict('goal_version_limit', 'This goal cannot accept another revision.');
}

export async function updateGoal(client: PoolClient, workspaceId: string, id: string, input: z.infer<typeof goalEdit>) {
  await editableGoal(client, workspaceId, id, input.version);
  const { rows: [goal] } = await client.query<Goal>(`UPDATE savings_goals
    SET version = version + 1, title = $4, target_paise = $5, saved_paise = $6, target_date = $7
    WHERE workspace_id = $1 AND id = $2 AND version = $3 AND archived_at IS NULL RETURNING ${fields}`,
  [workspaceId, id, input.version, ...goalValues(input)]);
  if (!goal) conflict('stale_version', 'This savings goal changed. Refresh before trying again.');
  return goalProgress(goal);
}

export async function archiveGoal(client: PoolClient, workspaceId: string, id: string, version: number) {
  await editableGoal(client, workspaceId, id, version);
  const { rows: [goal] } = await client.query<Goal>(`UPDATE savings_goals SET archived_at = now(), version = version + 1
    WHERE workspace_id = $1 AND id = $2 AND version = $3 AND archived_at IS NULL RETURNING ${fields}`,
  [workspaceId, id, version]);
  if (!goal) conflict('stale_version', 'This savings goal changed. Refresh before trying again.');
  return goalProgress(goal);
}
