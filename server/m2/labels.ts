import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { labelLimits } from '../../shared/labels.ts';
import type { TransactionLabel, TransactionLabels } from '../../shared/labels.ts';
import { inTransaction } from '../db.ts';
import { conflict, missing } from '../error.ts';
import { requireVersion } from '../model.ts';
import { identifier } from '../validation.ts';

export const labelInput = z.strictObject({
  name: z.string().max(80).trim().min(1).max(labelLimits.name).refine(value => [...value].every(character => {
    const code = character.codePointAt(0)!;
    return code >= 32 && (code < 127 || code > 159);
  }), 'Enter a label without control characters.'),
});
export const assignmentInput = z.strictObject({
  labelId: identifier, attached: z.boolean(), version: z.number().int().min(1).max(2147483647),
});
type Assignment = z.infer<typeof assignmentInput>;
type PostingState = Pick<TransactionLabels, 'version' | 'voided'>;

async function readLabels(client: PoolClient, workspaceId: string, transactionId: string, posting: PostingState) {
  const { rows: labels } = await client.query<TransactionLabel>(`SELECT l.id, l.name,
    EXISTS (SELECT 1 FROM transaction_labels tl WHERE tl.workspace_id = l.workspace_id
      AND tl.transaction_id = $2 AND tl.label_id = l.id) AS attached
    FROM labels l WHERE l.workspace_id = $1 ORDER BY lower(l.name), l.id`, [workspaceId, transactionId]);
  return { ...posting, labels };
}

const stateQuery = `SELECT version, voided_at IS NOT NULL AS voided FROM transactions
  WHERE workspace_id = $1 AND id = $2`;

export function readTransactionLabels(pool: Pool, workspaceId: string, transactionId: string) {
  return inTransaction(pool, async client => {
    const { rows: [posting] } = await client.query<PostingState>(stateQuery, [workspaceId, transactionId]);
    if (!posting) missing('Transaction');
    return readLabels(client, workspaceId, transactionId, posting);
  }, true);
}

/** Writes run inside the workspace-serialized runCommand callback. */
export async function createLabel(client: PoolClient, workspaceId: string, name: string) {
  const { rows: [total] } = await client.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM labels WHERE workspace_id = $1', [workspaceId]);
  if (total.count >= labelLimits.workspace) conflict('label_limit', 'This workspace has reached its label limit.');
  const id = randomUUID();
  await client.query('INSERT INTO labels (workspace_id, id, name) VALUES ($1, $2, $3)', [workspaceId, id, name]);
  return { id, name };
}

export async function setTransactionLabel(client: PoolClient, workspaceId: string, transactionId: string, input: Assignment) {
  const { rows: [posting] } = await client.query<PostingState>(stateQuery + ' FOR UPDATE', [workspaceId, transactionId]);
  if (!posting) missing('Transaction');
  requireVersion(posting, input.version);
  if (posting.voided) conflict('already_voided', 'Labels cannot be changed on voided transactions.');

  const { rows: [label] } = await client.query<{ id: string }>(
    'SELECT id FROM labels WHERE workspace_id = $1 AND id = $2', [workspaceId, input.labelId]);
  if (!label) missing('Label');
  const ids = [workspaceId, transactionId, label.id];
  const state = await readLabels(client, workspaceId, transactionId, posting);
  if (state.labels.find(item => item.id === label.id)?.attached === input.attached) return state;

  if (input.attached) {
    if (state.labels.filter(item => item.attached).length >= labelLimits.transaction) {
      conflict('transaction_label_limit', 'This transaction has reached its label limit.');
    }
    await client.query('INSERT INTO transaction_labels (workspace_id, transaction_id, label_id) VALUES ($1, $2, $3)', ids);
  } else {
    await client.query('DELETE FROM transaction_labels WHERE workspace_id = $1 AND transaction_id = $2 AND label_id = $3', ids);
  }
  const { rows: [updated] } = await client.query<PostingState>(`UPDATE transactions SET version = version + 1
    WHERE workspace_id = $1 AND id = $2 RETURNING version, voided_at IS NOT NULL AS voided`, [workspaceId, transactionId]);
  return readLabels(client, workspaceId, transactionId, updated);
}
