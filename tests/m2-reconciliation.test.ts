import assert from 'node:assert/strict';
import test from 'node:test';
import type { Transaction } from '../shared/contracts.ts';
import { compareStatementBalance } from '../server/m2/reconciliation.ts';

const id = (n: number) => 'aaaaaaaa-0000-4000-8000-' + String(n).padStart(12, '0');
const cutoff = '2026-06-15T00:00:00+05:30';
const equivalent = '2026-06-14T18:30:00.000Z';
const request = { workspaceId: id(1), accountId: id(2), cutoffExclusive: cutoff, statementPaise: '20' };
const account = Object.freeze({ workspaceId: id(1), id: id(2), currency: 'INR' as const, openingPaise: '-100' });
const posting = (n: number, fields: Partial<Transaction & { workspaceId: string }> = {}) => Object.freeze({
  workspaceId: id(1), id: id(n), accountId: id(2), destinationId: null, kind: 'expense' as const,
  occurredAt: '2026-06-14T18:29:59.999Z', voidedAt: null, amountPaise: '100', ...fields,
});
const snapshot = (postings: readonly ReturnType<typeof posting>[] = []) =>
  Object.freeze({ complete: true as const, throughExclusive: equivalent, account, postings: Object.freeze(postings) });

test('uses signed opening and postings, both transfer directions and the exclusive cutoff', () => {
  const ledger = snapshot([
    posting(10, { kind: 'income', amountPaise: '300' }),
    posting(11, { amountPaise: '25' }),
    posting(12, { kind: 'transfer', destinationId: id(3), amountPaise: '200' }),
    posting(13, { kind: 'transfer', accountId: id(3), destinationId: id(2).toUpperCase(), amountPaise: '40' }),
    posting(14, { occurredAt: equivalent }),
    posting(15, { occurredAt: '2026-06-15T00:00:01+05:30' }),
    posting(16, { voidedAt: '2026-07-01T00:00:00Z' }),
  ]);
  assert.deepEqual(compareStatementBalance(request, ledger), {
    ok: true, accountId: request.accountId, cutoffExclusive: equivalent,
    statementPaise: '20', ledgerPaise: '15', variancePaise: '5',
  });
  assert.equal(ledger.postings[3].destinationId, id(2).toUpperCase());
});

test('compares exact totals beyond safe Number precision, negative statements and zero variance', () => {
  const ledger = snapshot([
    posting(10, { amountPaise: '9000000000000000' }),
    posting(11, { amountPaise: '9000000000000000' }),
  ]);
  const result = compareStatementBalance({ ...request, statementPaise: '-18000000000000101' }, ledger);
  assert.ok(result.ok);
  assert.equal(result.ledgerPaise, '-18000000000000100');
  assert.equal(result.variancePaise, '-1');
  const empty = compareStatementBalance({ ...request, statementPaise: '-100' }, snapshot());
  assert.ok(empty.ok);
  assert.equal(empty.variancePaise, '0');
});

test('rejects incomplete or differently scoped input before returning a balance', () => {
  assert.deepEqual(compareStatementBalance(request, { complete: false }), { ok: false, code: 'incomplete_snapshot' });
  assert.deepEqual(compareStatementBalance(request, { ...snapshot(), throughExclusive: '2026-06-15T00:00:00Z' }),
    { ok: false, code: 'incomplete_snapshot' });
  assert.deepEqual(compareStatementBalance(request, { ...snapshot(), account: { ...account, workspaceId: id(9) } }),
    { ok: false, code: 'invalid_account' });
  for (const row of [posting(11, { workspaceId: id(9), occurredAt: cutoff }), posting(11, { accountId: id(9) })]) {
    assert.deepEqual(compareStatementBalance(request, snapshot([posting(10), row])),
      { ok: false, code: 'foreign_posting', index: 1 });
  }
});

test('rejects duplicate identities and malformed money, dates or transfer legs', () => {
  for (const fields of [{ amountPaise: '0' }, { amountPaise: '9000000000000001' }, { amountPaise: '10\n' },
    { occurredAt: '2026-02-30T00:00:00Z' }, { voidedAt: '' },
    { kind: 'transfer', destinationId: id(2) }, { kind: 'transfer', destinationId: null }] satisfies Partial<Transaction>[]) {
    assert.deepEqual(compareStatementBalance(request, snapshot([posting(11, fields)])),
      { ok: false, code: 'invalid_posting', index: 0 });
  }
  assert.deepEqual(compareStatementBalance(request, snapshot([posting(10), posting(11, { id: id(10).toUpperCase() })])),
    { ok: false, code: 'duplicate_posting', index: 1 });
  assert.deepEqual(compareStatementBalance({ ...request, statementPaise: '-0' }, snapshot()),
    { ok: false, code: 'invalid_request' });
});
