import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { check, conflict, HttpError } from '../error.ts';
import { createTransaction } from '../ledger.ts';
import { runCommand } from '../model.ts';
import type { Scope } from '../model.ts';
import { identifier } from '../validation.ts';
import { prepareCsvImport } from './csv-plan.ts';

const column = z.string().max(80).optional();
const requestSchema = z.strictObject({
  csv: z.string().max(256 * 1024),
  mapping: z.strictObject({
    kind: column, amount: column, occurredAt: column, account: column,
    category: column, destination: column, notes: column,
  }),
  revision: z.string().length(64).regex(/^[a-f0-9]+$/),
  decisions: z.array(z.strictObject({
    record: z.number().int().min(2).max(501),
    action: z.enum(['keep', 'skip']),
  })).max(500),
});

const limits = Object.freeze({ accounts: 1000, categories: 1000, transactions: 5000 });
type Snapshot =
  | { complete: false }
  | {
      complete: true;
      workspaceId: string;
      references: Parameters<typeof prepareCsvImport>[3];
      transactions: Parameters<typeof prepareCsvImport>[4];
    };

/** Load a fresh workspace-scoped snapshot using only this client. Return incomplete
 * if any limit truncates the result. Normalize database timestamps to ISO strings.
 * The caller must authorize Scope. The loader still needs a concurrency protocol
 * covering reference and ledger changes through commit.
 */
export type LoadBoundedImportSnapshot = (
  client: PoolClient, scope: Readonly<Scope>, bounds: typeof limits,
) => Promise<Snapshot>;

export function runCsvImportCommand(
  pool: Pool, scope: Scope, requestKey: string, request: unknown, loadSnapshot: LoadBoundedImportSnapshot,
) {
  const trustedScope = Object.freeze({ workspaceId: scope.workspaceId, userId: scope.userId });
  const key = check(identifier, requestKey);
  const payload = check(requestSchema, request);

  return runCommand(pool, { scope: trustedScope, operation: 'csv-import', key, payload }, async client => {
    const snapshot = await loadSnapshot(client, trustedScope, limits);
    if (!snapshot.complete || snapshot.workspaceId !== trustedScope.workspaceId
      || !Array.isArray(snapshot.references?.accounts) || !Array.isArray(snapshot.references?.categories)
      || !Array.isArray(snapshot.transactions) || snapshot.references.accounts.length > limits.accounts
      || snapshot.references.categories.length > limits.categories || snapshot.transactions.length > limits.transactions) {
      conflict('import_snapshot_unavailable', 'A complete workspace snapshot is required for this import.');
    }

    const prepared = prepareCsvImport({ revision: payload.revision, decisions: payload.decisions },
      payload.csv, payload.mapping, snapshot.references, snapshot.transactions);
    if (!prepared.ok) {
      if (prepared.stage === 'decisions' && prepared.code === 'stale') {
        conflict('stale_import_review', 'The import review changed. Review the current rows before retrying.');
      }
      if (prepared.stage === 'transaction_snapshot' || prepared.stage === 'reference_snapshot') {
        conflict('import_snapshot_unavailable', 'A valid workspace snapshot is required for this import.');
      }
      throw new HttpError(400, 'invalid_import_plan', 'Resolve the import errors before retrying.');
    }

    const posted: { record: number; transactionId: string }[] = [];
    for (const { record, input } of prepared.plan.selected) {
      const saved = await createTransaction(client, trustedScope.workspaceId, input);
      posted.push({ record, transactionId: saved.id });
    }
    return { posted, skippedRecords: prepared.plan.skippedRecords };
  });
}
