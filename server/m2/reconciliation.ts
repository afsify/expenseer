import type { Account, Transaction } from '../../shared/contracts.ts';
import { MAX_PAISE, validLedgerDate } from '../../shared/money.ts';

type Scoped<T> = Readonly<T & { workspaceId: string }>;
type Posting = Scoped<Pick<Transaction, 'id' | 'kind' | 'accountId' | 'destinationId' |
  'amountPaise' | 'occurredAt' | 'voidedAt'>>;
type Snapshot =
  | { complete: false }
  | { complete: true; throughExclusive: string;
      account: Scoped<Pick<Account, 'id' | 'currency' | 'openingPaise'>>; postings: readonly Posting[] };
type Request = Readonly<{ workspaceId: string; accountId: string; cutoffExclusive: string; statementPaise: string }>;
type Comparison =
  | { ok: true; accountId: string; cutoffExclusive: string; statementPaise: string;
      ledgerPaise: string; variancePaise: string }
  | { ok: false; code: 'invalid_request' | 'incomplete_snapshot' | 'invalid_account' }
  | { ok: false; code: 'foreign_posting' | 'invalid_posting' | 'duplicate_posting'; index: number };

function uuid(value: unknown) {
  return typeof value === 'string' && value.length === 36
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase() : undefined;
}
const timestamp = (value: unknown): value is string => typeof value === 'string' && validLedgerDate(value);
const signedPaise = (value: unknown): value is string => typeof value === 'string' && value.length <= 32
  && /^(?:0|-?[1-9][0-9]*)(?![\s\S])/.test(value);

/** Compare a statement with today's effective ledger entries dated before the cutoff.
 * Caller supplies authorized scope and a complete snapshot from the opening balance
 * through that cutoff. Scope tags and completeness checks do not establish authorization.
 * Later edits or voids are reflected in the current ledger view.
 */
export function compareStatementBalance(request: Request, snapshot: Snapshot): Comparison {
  const workspaceId = uuid(request?.workspaceId);
  const accountId = uuid(request?.accountId);
  if (!workspaceId || !accountId || !timestamp(request.cutoffExclusive) || !signedPaise(request.statementPaise)) {
    return { ok: false, code: 'invalid_request' };
  }
  const cutoff = Date.parse(request.cutoffExclusive);
  if (snapshot?.complete !== true || !timestamp(snapshot.throughExclusive) || Date.parse(snapshot.throughExclusive) !== cutoff
      || !Array.isArray(snapshot.postings)) return { ok: false, code: 'incomplete_snapshot' };

  const account = snapshot.account;
  if (!account || uuid(account.id) !== accountId || uuid(account.workspaceId) !== workspaceId
      || account.currency !== 'INR' || !signedPaise(account.openingPaise)) return { ok: false, code: 'invalid_account' };
  let balance = BigInt(account.openingPaise);
  if (balance < -MAX_PAISE || balance > MAX_PAISE) return { ok: false, code: 'invalid_account' };

  const seen = new Set<string>();
  for (const [index, posting] of snapshot.postings.entries()) {
    if (!posting || uuid(posting.workspaceId) !== workspaceId) return { ok: false, code: 'foreign_posting', index };
    const id = uuid(posting.id);
    const source = uuid(posting.accountId);
    const destination = uuid(posting.destinationId);
    const transfer = posting.kind === 'transfer';
    if (!id || !source || !timestamp(posting.occurredAt)
        || (posting.voidedAt !== null && !timestamp(posting.voidedAt))
        || !signedPaise(posting.amountPaise)
        || (transfer ? !destination || source === destination
          : (posting.kind !== 'income' && posting.kind !== 'expense') || posting.destinationId !== null)) {
      return { ok: false, code: 'invalid_posting', index };
    }
    if (source !== accountId && destination !== accountId) return { ok: false, code: 'foreign_posting', index };
    if (seen.has(id)) return { ok: false, code: 'duplicate_posting', index };
    seen.add(id);
    const amount = BigInt(posting.amountPaise);
    if (amount <= 0n || amount > MAX_PAISE) return { ok: false, code: 'invalid_posting', index };

    if (posting.voidedAt === null && Date.parse(posting.occurredAt) < cutoff) {
      balance += posting.kind === 'income' || destination === accountId ? amount : -amount;
    }
  }
  return { ok: true, accountId, cutoffExclusive: new Date(cutoff).toISOString(), statementPaise: request.statementPaise,
    ledgerPaise: balance.toString(), variancePaise: (BigInt(request.statementPaise) - balance).toString() };
}
