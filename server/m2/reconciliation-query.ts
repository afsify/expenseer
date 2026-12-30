import type { Pool } from 'pg';
import { z } from 'zod';
import { parseRupees, validLedgerDate } from '../../shared/money.ts';
import { inTransaction } from '../db.ts';
import { check, HttpError, missing } from '../error.ts';
import type { Scope } from '../model.ts';
import { identifier } from '../validation.ts';
import { compareStatementBalance } from './reconciliation.ts';

const decimalBalance = z.string().max(18).transform((value, context) => {
  try {
    return parseRupees(value).toString();
  } catch {
    context.addIssue({ code: 'custom', message: 'Enter a signed INR amount with up to two decimal places.' });
    return z.NEVER;
  }
});
const input = z.strictObject({
  cutoffExclusive: z.string().refine(validLedgerDate, 'Enter a valid timestamp with a time-zone offset.'),
  statementBalance: decimalBalance,
});
const maxPostings = 5000;
type Complete = Extract<Parameters<typeof compareStatementBalance>[1], { complete: true }>;
type Posting = Complete['postings'][number];
type DbPosting = Omit<Posting, 'occurredAt' | 'voidedAt'> & {
  occurredAt: Date | string; voidedAt: Date | string | null;
};

const accountQuery = `SELECT workspace_id AS "workspaceId", id, currency, opening_paise::text AS "openingPaise"
  FROM accounts WHERE workspace_id = $1::uuid AND id = $2::uuid`;
const postingQuery = `SELECT workspace_id AS "workspaceId", id, kind, account_id AS "accountId",
    destination_id AS "destinationId", amount_paise::text AS "amountPaise",
    occurred_at AS "occurredAt", voided_at AS "voidedAt"
  FROM transactions
  WHERE workspace_id = $1::uuid AND (account_id = $2::uuid OR destination_id = $2::uuid)
    AND occurred_at < $3::timestamptz AND voided_at IS NULL
  ORDER BY occurred_at DESC, id DESC LIMIT $4`;

function iso(value: Date | string) {
  if (typeof value === 'string') return value;
  return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : '';
}

export async function readStatementComparison(pool: Pool, scope: Readonly<Scope>, rawAccountId: unknown, body: unknown) {
  const accountId = check(identifier, rawAccountId).toLowerCase();
  const { cutoffExclusive, statementBalance: statementPaise } = check(input, body);
  const workspaceId = scope.workspaceId.toLowerCase();
  return inTransaction(pool, async client => {
    const invalid = () => new HttpError(500, 'reconciliation_snapshot_unavailable', 'Expenseer could not verify this account balance.');
    const accountRows = (await client.query<Complete['account']>(accountQuery, [workspaceId, accountId])).rows;
    if (!accountRows.length) missing('Account');
    const account = accountRows[0];
    if (accountRows.length !== 1 || account?.workspaceId !== workspaceId || account.id !== accountId) throw invalid();

    const postings = (await client.query<DbPosting>(postingQuery, [workspaceId, accountId, cutoffExclusive, maxPostings + 1])).rows;
    if (postings.length > maxPostings) {
      throw new HttpError(422, 'reconciliation_range_too_large', 'The account has too many postings before this cutoff.');
    }
    const normalized: Posting[] = [];
    for (const row of postings) {
      if (!row) throw invalid();
      normalized.push({ ...row, occurredAt: iso(row.occurredAt), voidedAt: row.voidedAt === null ? null : iso(row.voidedAt) });
    }
    const result = compareStatementBalance({ workspaceId, accountId, cutoffExclusive, statementPaise },
      { account, postings: normalized, complete: true, throughExclusive: cutoffExclusive });
    if (!result.ok) throw invalid();
    return result;
  }, true);
}
