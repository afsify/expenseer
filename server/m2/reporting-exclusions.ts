import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { conflict, missing } from '../error.ts';
import { requireVersion } from '../model.ts';
import type { Scope } from '../model.ts';

export const reportingExclusionInput = z.strictObject({
  excluded: z.boolean(), version: z.number().int().min(1).max(2147483647),
});

async function expense(reader: Pool | PoolClient, workspaceId: string, id: string, lock = false) {
  const { rows: [row] } = await reader.query<{ version: number; kind: string; voided_at: Date | null; excluded: boolean }>(
    `SELECT t.version, t.kind, t.voided_at, COALESCE((SELECT e.excluded FROM reporting_exclusion_events e
      WHERE e.workspace_id = t.workspace_id AND e.transaction_id = t.id ORDER BY e.transaction_version DESC LIMIT 1), false)
      AS excluded FROM transactions t WHERE t.workspace_id = $1 AND t.id = $2` + (lock ? ' FOR UPDATE OF t' : ''),
    [workspaceId, id]);
  if (!row) missing('Transaction');
  return row;
}

export async function readReportingExclusion(pool: Pool, scope: Scope, id: string) {
  const row = await expense(pool, scope.workspaceId, id);
  return { excluded: row.excluded, version: row.version, eligible: row.kind === 'expense' && row.voided_at === null };
}

export async function setReportingExclusion(client: PoolClient, scope: Scope, id: string,
  input: z.infer<typeof reportingExclusionInput>) {
  const row = await expense(client, scope.workspaceId, id, true);
  if (row.kind !== 'expense' || row.voided_at !== null) conflict('reporting_exclusion_ineligible', 'Only active expenses can change reporting status.');
  requireVersion(row, input.version);
  if (row.excluded === input.excluded) return { excluded: row.excluded, version: row.version, changed: false };
  if (row.version === 2147483647) conflict('reporting_exclusion_version_limit', 'This expense cannot accept another revision.');
  const version = row.version + 1;
  const update = await client.query('UPDATE transactions SET version = $3 WHERE workspace_id = $1 AND id = $2 AND version = $4',
    [scope.workspaceId, id, version, row.version]);
  if (update.rowCount !== 1) conflict('stale_version', 'The transaction changed. Refresh before trying again.');
  await client.query(`INSERT INTO reporting_exclusion_events
    (workspace_id, transaction_id, transaction_version, actor_id, excluded) VALUES ($1,$2,$3,$4,$5)`,
  [scope.workspaceId, id, version, scope.userId, input.excluded]);
  return { excluded: input.excluded, version, changed: true };
}
