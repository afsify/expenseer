import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_MANUAL_CARD_STATEMENTS, MAX_MANUAL_CARD_CREDITS, summarizeManualCardStatements } from '../shared/m4/manual-card-statements.ts';
import { MAX_PAISE } from '../shared/money.ts';

const owner = { workspaceId: '10000000-0000-4000-8000-000000000001', userId: '10000000-0000-4000-8000-000000000002' };
const other = { workspaceId: '10000000-0000-4000-8000-000000000003', userId: '10000000-0000-4000-8000-000000000004' };
const accountId = '20000000-0000-4000-8000-000000000001';
const account = { ...owner, accountId, kind: 'credit_card', currency: 'INR' };
const first = { ...owner, accountId, id: '30000000-0000-4000-8000-000000000001',
  periodStart: '2026-01-01', periodEnd: '2026-01-31', dueDate: '2026-02-10',
  billedAmount: '1000.03', billedPrincipal: '900.02', minimumDueAtIssue: '100.01' };
const second = { ...first, id: '30000000-0000-4000-8000-000000000002',
  periodStart: '2026-02-01', periodEnd: '2026-02-28', dueDate: '2026-03-10',
  billedPrincipal: null, minimumDueAtIssue: null };
const credit = { ...owner, accountId, statementId: first.id, id: '40000000-0000-4000-8000-000000000001',
  creditedDate: '2026-02-01', amountCredited: '250.01' };
const another = { ...credit, id: '40000000-0000-4000-8000-000000000002', creditedDate: '2026-03-01', amountCredited: '750.02' };
const input = { account, asOf: '2026-03-01', statements: [second, first], credits: [credit] };
const sum = (changes: Record<string, unknown> = {}) => summarizeManualCardStatements(owner, { ...input, ...changes });

test('manual billed amounts and actually recorded credits are exact per statement, not ledger or payoff totals', () => {
  assert.deepEqual(sum(), {
    currency: 'INR', accountId, asOf: input.asOf, basis: 'manual_billed_amount_and_recorded_credits',
    actualCardBalanceAvailable: false, lenderPayoffAvailable: false, aggregateAcrossStatementsAvailable: false,
    statements: [
      { id: first.id, periodStart: first.periodStart, periodEnd: first.periodEnd, dueDate: first.dueDate,
        billedAmountPaise: '100003', billedPrincipalPaise: '90002', minimumDueAtIssuePaise: '10001',
        recordedCreditsPaise: '25001', remainingRecordedStatementPaise: '75002', recordedBilledAmountCovered: false, creditCount: 1 },
      { id: second.id, periodStart: second.periodStart, periodEnd: second.periodEnd, dueDate: second.dueDate,
        billedAmountPaise: '100003', billedPrincipalPaise: null, minimumDueAtIssuePaise: null,
        recordedCreditsPaise: '0', remainingRecordedStatementPaise: '100003', recordedBilledAmountCovered: false, creditCount: 0 },
    ],
  });
  assert.deepEqual(sum({ statements: [first, second] }), sum());
  const paid = sum({ credits: [another, credit] }).statements[0];
  assert.equal(paid.remainingRecordedStatementPaise, '0');
  assert.equal(paid.recordedBilledAmountCovered, true);
  assert.equal(paid.minimumDueAtIssuePaise, '10001');
  assert.equal(paid.billedPrincipalPaise, '90002');
  assert.deepEqual(sum({ credits: [another, credit] }), sum({ credits: [credit, another] }));
  assert.deepEqual(sum({ statements: [], credits: [] }).statements, []);
});

test('validates exact billed and credited amount boundaries, never over-credits or infers principal', () => {
  const maximum = { ...first, billedAmount: '90000000000000.00', billedPrincipal: null, minimumDueAtIssue: null };
  const large = sum({ statements: [maximum], credits: [{ ...credit, amountCredited: '90000000000000.00' }] }).statements[0];
  assert.equal(large.recordedCreditsPaise, MAX_PAISE.toString());
  assert.equal(large.remainingRecordedStatementPaise, '0');
  assert.throws(() => sum({ statements: [maximum], credits: [{ ...credit, amountCredited: '90000000000000.00' }, { ...another, amountCredited: '0.01' }] }));
  for (const billedAmount of ['-1', '1.001', '1e3', '01', '1\n', '90000000000000.01', 2]) {
    assert.throws(() => sum({ statements: [{ ...first, billedAmount }] }));
  }
  for (const changed of [{ billedPrincipal: '1000.04' }, { minimumDueAtIssue: '1000.04' }, { billedPrincipal: '-1' }, { minimumDueAtIssue: '1e2' }]) {
    assert.throws(() => sum({ statements: [{ ...first, ...changed }] }));
  }
  for (const amountCredited of ['0', '-1', '1000.04', '1.001', '1e3', '01', 3]) {
    assert.throws(() => sum({ credits: [{ ...credit, amountCredited }] }));
  }
  assert.throws(() => sum({ credits: [credit, { ...another, amountCredited: '750.03' }] }));
  const zero = sum({ statements: [{ ...first, billedAmount: '0', billedPrincipal: '0', minimumDueAtIssue: '0' }], credits: [] }).statements[0];
  assert.equal(zero.remainingRecordedStatementPaise, '0');
  assert.equal(zero.recordedBilledAmountCovered, true);
  assert.throws(() => sum({ statements: [{ ...first, billedAmount: '0', billedPrincipal: null, minimumDueAtIssue: null }] }));
});

test('rejects mixed scope/card/currency, repeated credit across statements and undeclared references', () => {
  assert.throws(() => summarizeManualCardStatements(other, input));
  for (const changes of [{ kind: 'cash' }, { currency: 'USD' }, { userId: other.userId }, { workspaceId: other.workspaceId }]) {
    assert.throws(() => sum({ account: { ...account, ...changes } }));
  }
  for (const changes of [{ workspaceId: other.workspaceId }, { userId: other.userId }, { accountId: other.userId }]) {
    assert.throws(() => sum({ statements: [{ ...first, ...changes }] }));
    assert.throws(() => sum({ credits: [{ ...credit, ...changes }] }));
  }
  assert.throws(() => sum({ credits: [credit, { ...credit, statementId: second.id, creditedDate: '2026-03-01' }] }));
  assert.throws(() => sum({ credits: [{ ...credit, statementId: other.userId }] }));
  assert.throws(() => sum({ statements: [first, { ...second, id: first.id }] }));
  assert.throws(() => sum({ credits: [{ ...credit, ledgerPosting: true }] }));
});

test('closed periods are inclusive and nonoverlapping, credits dated after close through as-of, calendar validated', () => {
  for (const changes of [{ periodStart: first.periodEnd }, { periodStart: '2026-01-01' }, { periodEnd: '2026-02-30' },
    { periodEnd: '2026-03-02' }, { periodStart: '2026-03-01' }, { dueDate: '2026-02-27' }, { dueDate: '2026-02-29' }]) {
    assert.throws(() => sum({ statements: [first, { ...second, ...changes }] }));
  }
  for (const creditedDate of ['2026-01-30', '2026-03-02', '2026-02-29']) {
    assert.throws(() => sum({ credits: [{ ...credit, creditedDate }] }));
  }
  assert.throws(() => sum({ asOf: '2026-02-30' }));
  assert.equal(sum({ credits: [{ ...credit, creditedDate: first.periodEnd }, another] }).statements[0].creditCount, 2);
  const leap = { ...first, periodStart: '2024-02-01', periodEnd: '2024-02-29', dueDate: '2024-03-01' };
  assert.equal(sum({ statements: [leap], credits: [] }).statements[0].periodEnd, '2024-02-29');
});

test('bounded supplied history is deterministic and never silently truncated or changes caller snapshots', () => {
  const credits = Array.from({ length: MAX_MANUAL_CARD_CREDITS }, (_, i) => Object.freeze({
    ...credit, id: '40000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'), amountCredited: '0.01',
  }));
  const frozen = Object.freeze({ ...input, account: Object.freeze(account), statements: Object.freeze([Object.freeze(first), Object.freeze(second)]), credits: Object.freeze(credits) });
  assert.equal(summarizeManualCardStatements(owner, frozen).statements[0].recordedCreditsPaise, '1000');
  assert.throws(() => sum({ credits: [...credits, another] }));
  const statements = Array.from({ length: MAX_MANUAL_CARD_STATEMENTS }, (_, i) => {
    const day = new Date(Date.UTC(2020, 0, i + 1)).toISOString().slice(0, 10);
    return { ...first, id: '30000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'), periodStart: day, periodEnd: day, dueDate: day };
  });
  assert.equal(sum({ statements, credits: [] }).statements.length, MAX_MANUAL_CARD_STATEMENTS);
  assert.throws(() => sum({ statements: [...statements, first], credits: [] }));
  assert.equal(frozen.credits[0].amountCredited, '0.01');
});
