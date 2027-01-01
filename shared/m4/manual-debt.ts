import { z } from 'zod';
import { MAX_PAISE, parseRupees, validLedgerDate } from '../money.ts';

/** Manual INR principal tracking only. These are not ledger entries, account
 * balances, lender payoff quotes or payment instructions. Interest/fees are
 * explicitly supplied costs, never inferred and never added to principal.
 * Server-side auth, persistence and complete export admission are separate
 * future boundaries. This pure validator rejects mixed ownership but does
 * not authenticate caller identity. */
const id = z.uuid().transform(value => value.toLowerCase());
const date = z.string().length(10).refine(value => validLedgerDate(value + 'T00:00:00Z'));
const scope = z.strictObject({ workspaceId: id, userId: id });
const amount = z.string().min(1).max(17).regex(/^(0|[1-9][0-9]{0,13})(\.[0-9]{1,2})?(?![\s\S])/);
const debt = z.strictObject({
  workspaceId: id, userId: id, id, openingDate: date, openingPrincipal: amount,
});
const repayment = z.strictObject({
  workspaceId: id, userId: id, debtId: id, id, date,
  principal: amount, interestAndFees: amount,
});
export const MAX_MANUAL_REPAYMENTS = 1000;
const input = z.strictObject({
  asOf: date, debt, repayments: z.array(repayment).max(MAX_MANUAL_REPAYMENTS),
});

function bounded(value: bigint): bigint {
  if (value < 0n || value > MAX_PAISE) throw new RangeError('Manual debt amount exceeds the supported range.');
  return value;
}

function sameScope(owner: z.infer<typeof scope>, row: { workspaceId: string; userId: string }) {
  if (owner.workspaceId !== row.workspaceId || owner.userId !== row.userId) {
    throw new RangeError('Manual debt records do not match the owner scope.');
  }
}

/** Complete input for one debt and one explicit as-of date. Caller must supply
 * all repayments through that date; future/foreign/duplicate rows fail closed.
 * No automatic posting, inferred interest, net-worth or category reporting.
 * A paid-down principal is not a claim that every lender obligation is settled. */
export function summarizeManualDebt(rawOwner: unknown, rawInput: unknown) {
  const owner = scope.parse(rawOwner);
  const item = input.parse(rawInput);
  sameScope(owner, item.debt);
  if (item.asOf < item.debt.openingDate) throw new RangeError('Choose an as-of date on or after the opening date.');
  const opening = bounded(parseRupees(item.debt.openingPrincipal));
  if (opening === 0n) throw new RangeError('Opening principal must be positive.');
  let principalPaid = 0n;
  let costPaid = 0n;
  let totalPaid = 0n;
  const seen = new Set<string>();
  for (const row of item.repayments) {
    sameScope(owner, row);
    if (row.debtId !== item.debt.id || seen.has(row.id)) throw new RangeError('Repayment reference is invalid or duplicated.');
    seen.add(row.id);
    if (row.date < item.debt.openingDate || row.date > item.asOf) throw new RangeError('Repayment is outside the selected period.');
    const principal = bounded(parseRupees(row.principal));
    const costs = bounded(parseRupees(row.interestAndFees));
    const paid = bounded(principal + costs);
    if (paid === 0n) throw new RangeError('A manually recorded repayment must be positive.');
    principalPaid = bounded(principalPaid + principal);
    if (principalPaid > opening) throw new RangeError('Principal repayments exceed opening principal.');
    costPaid = bounded(costPaid + costs);
    totalPaid = bounded(totalPaid + paid);
  }
  const remaining = opening - principalPaid;
  return {
    currency: 'INR' as const, debtId: item.debt.id, asOf: item.asOf,
    openingPrincipalPaise: opening.toString(), principalPaidPaise: principalPaid.toString(),
    interestAndFeesPaidPaise: costPaid.toString(), totalRecordedPaidPaise: totalPaid.toString(),
    remainingPrincipalPaise: remaining.toString(), principalSettled: remaining === 0n,
    repaymentCount: seen.size,
  };
}
