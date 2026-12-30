import { createHash } from 'node:crypto';
import type { TransactionInput } from '../../shared/contracts.ts';
import { reviewCsvDuplicates } from './csv-duplicates.ts';

type Review = ReturnType<typeof reviewCsvDuplicates>;
type ReviewArgs = Parameters<typeof reviewCsvDuplicates>;
type Posting = Readonly<{ record: number; input: Readonly<TransactionInput> }>;
type PlanResult =
  | Extract<Review, { ok: false }>
  | { ok: false; stage: 'decisions'; code: 'invalid' | 'stale' }
  | { ok: false; stage: 'decisions'; code: 'missing' | 'duplicate' | 'unexpected'; records: number[] }
  | { ok: true; plan: Readonly<{ selected: readonly Posting[]; skippedRecords: readonly number[] }> };

/** This digest identifies review content only. It grants no authorization and is not a posting key. */
export function previewImportDecisions(...args: ReviewArgs) {
  const review = reviewCsvDuplicates(...args);
  if (!review.ok) return review;

  const rows = review.rows.map(({ record, input }) => [
    record, input.kind, input.accountId, input.destinationId ?? null, input.categoryId ?? null,
    input.amount, input.occurredAt, input.notes,
  ]);
  const groups = review.possibleDuplicates.map(({ records, existingTransactionIds }) => [records, existingTransactionIds]);
  const revision = createHash('sha256')
    .update(JSON.stringify(['expenseer-csv-duplicate-decisions-v1', review.headers, rows, groups]))
    .digest('hex');
  return { ...review, revision };
}

/** Recompute the review against the supplied snapshots before accepting any decisions. */
export function prepareCsvImport(submission: unknown, ...args: ReviewArgs): PlanResult {
  const review = previewImportDecisions(...args);
  if (!review.ok) return review;
  if (!submission || typeof submission !== 'object' || !('revision' in submission)
    || typeof submission.revision !== 'string' || !('decisions' in submission) || !Array.isArray(submission.decisions)) {
    return { ok: false, stage: 'decisions', code: 'invalid' };
  }
  if (submission.revision !== review.revision) return { ok: false, stage: 'decisions', code: 'stale' };

  const flagged = new Set(review.possibleDuplicates.flatMap(group => group.records));
  const choices = new Map<number, 'keep' | 'skip'>();
  for (const decision of submission.decisions as unknown[]) {
    if (!decision || typeof decision !== 'object' || !('record' in decision) || typeof decision.record !== 'number'
      || !Number.isSafeInteger(decision.record) || !('action' in decision)
      || (decision.action !== 'keep' && decision.action !== 'skip')) {
      return { ok: false, stage: 'decisions', code: 'invalid' };
    }
    const { record, action } = decision;
    if (!flagged.has(record)) return { ok: false, stage: 'decisions', code: 'unexpected', records: [record] };
    if (choices.has(record)) return { ok: false, stage: 'decisions', code: 'duplicate', records: [record] };
    choices.set(record, action);
  }
  const missing = review.rows.filter(row => flagged.has(row.record) && !choices.has(row.record)).map(row => row.record);
  if (missing.length) return { ok: false, stage: 'decisions', code: 'missing', records: missing };

  const selected: Posting[] = [];
  const skippedRecords: number[] = [];
  for (const { record, input } of review.rows) {
    if (choices.get(record) === 'skip') skippedRecords.push(record);
    else selected.push(Object.freeze({ record, input: Object.freeze({ ...input }) }));
  }
  return { ok: true, plan: Object.freeze({ selected: Object.freeze(selected), skippedRecords: Object.freeze(skippedRecords) }) };
}
