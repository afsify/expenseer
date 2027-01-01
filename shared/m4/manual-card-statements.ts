import { z } from 'zod';
import { parseRupees, validLedgerDate } from '../money.ts';

/** Manual snapshots of amounts billed by a card issuer and credits explicitly
 * allocated to an individual statement. Never post another transfer, infer a
 * lender payoff, calculate financing costs or aggregate across statement cycles
 * (which may include carried balances). Scoped input validation is not auth. */
const id = z.uuid().transform(value => value.toLowerCase());
const date = z.string().length(10).refine(value => validLedgerDate(value + 'T00:00:00Z'));
const scope = z.strictObject({ workspaceId: id, userId: id });
const amount = z.string().min(1).max(17).regex(/^(0|[1-9][0-9]{0,13})(\.[0-9]{1,2})?(?![\s\S])/);
const account = scope.extend({ accountId: id, kind: z.literal('credit_card'), currency: z.literal('INR') });
const statement = scope.extend({
  accountId: id, id, periodStart: date, periodEnd: date, dueDate: date,
  billedAmount: amount, billedPrincipal: amount.nullable(), minimumDueAtIssue: amount.nullable(),
});
const credit = scope.extend({
  accountId: id, statementId: id, id, creditedDate: date, amountCredited: amount,
});
export const MAX_MANUAL_CARD_STATEMENTS = 120;
export const MAX_MANUAL_CARD_CREDITS = 1000;
const input = z.strictObject({
  account, asOf: date,
  statements: z.array(statement).max(MAX_MANUAL_CARD_STATEMENTS),
  credits: z.array(credit).max(MAX_MANUAL_CARD_CREDITS),
});

function checkScope(owner: z.infer<typeof scope>, accountId: string, row: z.infer<typeof scope> & { accountId: string }) {
  if (row.workspaceId !== owner.workspaceId || row.userId !== owner.userId || row.accountId !== accountId) {
    throw new RangeError('Card record does not match the owner and card scope.');
  }
}

/** Caller supplies issuer-billed debt (positive amount owed, not signed
 * ledger balance) and credits actually applied to each statement on/after
 * closing. Credit balances, adjustments or excess credits are not modeled.
 * Billed principal and minimum due are optional historical issuer-supplied
 * information; credit allocation to principal and current minimum cannot be
 * inferred. Distinct periods may contain carried balances; never sum them.
 * Record IDs must identify each supplied credit once, not separate allocations
 * of a single credit. Undisclosed duplicate records cannot be detected here. */
export function summarizeManualCardStatements(rawOwner: unknown, rawInput: unknown) {
  const owner = scope.parse(rawOwner);
  const data = input.parse(rawInput);
  checkScope(owner, data.account.accountId, data.account);
  const ordered = [...data.statements].sort((a, b) => a.periodStart.localeCompare(b.periodStart));
  const rows = new Map<string, { statement: z.infer<typeof statement>; billed: bigint; principal: bigint | null; minimum: bigint | null; credited: bigint; creditCount: number }>();
  let previousEnd = '';
  for (const entry of ordered) {
    checkScope(owner, data.account.accountId, entry);
    if (rows.has(entry.id) || entry.periodStart <= previousEnd || entry.periodEnd < entry.periodStart
        || entry.dueDate < entry.periodEnd || entry.periodEnd > data.asOf) {
      throw new RangeError('Invalid, duplicated, overlapping or unclosed statement period.');
    }
    previousEnd = entry.periodEnd;
    const billed = parseRupees(entry.billedAmount);
    const principal = entry.billedPrincipal === null ? null : parseRupees(entry.billedPrincipal);
    const minimum = entry.minimumDueAtIssue === null ? null : parseRupees(entry.minimumDueAtIssue);
    if ((principal !== null && principal > billed) || (minimum !== null && minimum > billed)) {
      throw new RangeError('Historical principal or minimum exceeds the billed amount.');
    }
    rows.set(entry.id, { statement: entry, billed, principal, minimum, credited: 0n, creditCount: 0 });
  }
  const seen = new Set<string>();
  for (const item of data.credits) {
    checkScope(owner, data.account.accountId, item);
    const row = rows.get(item.statementId);
    if (!row || seen.has(item.id) || item.creditedDate < row.statement.periodEnd || item.creditedDate > data.asOf) {
      throw new RangeError('Unknown, duplicated or out-of-period statement credit.');
    }
    const credited = parseRupees(item.amountCredited);
    if (credited === 0n || row.credited + credited > row.billed) {
      throw new RangeError('Recorded credit must be positive and not exceed the statement amount.');
    }
    seen.add(item.id);
    row.credited += credited;
    row.creditCount++;
  }
  return {
    currency: 'INR' as const, accountId: data.account.accountId, asOf: data.asOf,
    basis: 'manual_billed_amount_and_recorded_credits' as const,
    actualCardBalanceAvailable: false as const, lenderPayoffAvailable: false as const,
    aggregateAcrossStatementsAvailable: false as const,
    statements: [...rows.values()].map(({ statement, billed, principal, minimum, credited, creditCount }) => ({
      id: statement.id, periodStart: statement.periodStart, periodEnd: statement.periodEnd, dueDate: statement.dueDate,
      billedAmountPaise: billed.toString(), billedPrincipalPaise: principal?.toString() ?? null,
      minimumDueAtIssuePaise: minimum?.toString() ?? null,
      recordedCreditsPaise: credited.toString(),
      remainingRecordedStatementPaise: (billed - credited).toString(),
      recordedBilledAmountCovered: billed === credited, creditCount,
    })),
  };
}
