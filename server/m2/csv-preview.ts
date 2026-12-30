import type { Pool } from 'pg';
import { z } from 'zod';
import { inTransaction } from '../db.ts';
import { check, conflict } from '../error.ts';
import type { Scope } from '../model.ts';
import { previewImportDecisions } from './csv-plan.ts';
import { loadBoundedImportSnapshot } from './csv-snapshot.ts';

const column = z.string().max(80).optional();
const input = z.strictObject({
  csv: z.string().max(256 * 1024),
  mapping: z.strictObject({
    kind: column, amount: column, occurredAt: column, account: column,
    category: column, destination: column, notes: column,
  }),
});
// Match the confirm command's snapshot bounds.
const bounds = { accounts: 1000, categories: 1000, transactions: 5000 } as const;

export async function previewCsvImport(pool: Pool, scope: Scope, body: unknown) {
  const { csv, mapping } = check(input, body);
  return inTransaction(pool, async client => {
    const snapshot = await loadBoundedImportSnapshot(client, scope, bounds);
    if (!snapshot.complete || snapshot.workspaceId !== scope.workspaceId) {
      conflict('import_snapshot_unavailable', 'A complete workspace snapshot is required for this import.');
    }
    const review = previewImportDecisions(csv, mapping, snapshot.references, snapshot.transactions);
    if (!review.ok) {
      if (review.stage === 'preview' || review.stage === 'references') return review;
      conflict('import_snapshot_unavailable', 'A valid workspace snapshot is required for this import.');
    }

    return {
      ok: true as const, revision: review.revision, records: review.rows.map(row => row.record),
      possibleDuplicates: review.possibleDuplicates.map(group => ({
        records: group.records, existingMatchCount: group.existingTransactionIds.length,
      })),
    };
  }, true);
}
