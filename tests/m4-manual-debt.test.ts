import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_MANUAL_REPAYMENTS, summarizeManualDebt } from '../shared/m4/manual-debt.ts';
import { MAX_PAISE } from '../shared/money.ts';

const owner = { workspaceId: '10000000-0000-4000-8000-000000000001', userId: '10000000-0000-4000-8000-000000000002' };
const other = { workspaceId: '10000000-0000-4000-8000-000000000003', userId: '10000000-0000-4000-8000-000000000004' };
const debt = { ...owner, id: '20000000-0000-4000-8000-000000000001', openingDate: '2026-01-01', openingPrincipal: '1000.03' };
const row = { ...owner, debtId: debt.id, id: '30000000-0000-4000-8000-000000000001',
  date: '2026-01-10', principal: '100.01', interestAndFees: '12.02' };
const second = { ...row, id: '30000000-0000-4000-8000-000000000002', date: '2026-02-02', principal: '0', interestAndFees: '1.01' };
const input = { asOf: '2026-03-01', debt, repayments: [row, second] };
const sum = (change: Record<string, unknown> = {}) => summarizeManualDebt(owner, { ...input, ...change });

test('manual INR principal and non-principal costs remain separate with exact paise', () => {
  assert.deepEqual(sum(), { currency: 'INR', debtId: debt.id, asOf: input.asOf,
    openingPrincipalPaise: '100003', principalPaidPaise: '10001', interestAndFeesPaidPaise: '1303',
    totalRecordedPaidPaise: '11304', remainingPrincipalPaise: '90002', principalSettled: false, repaymentCount: 2 });
  assert.deepEqual(sum({ repayments: [second, row] }), sum());
  assert.equal(sum({ repayments: [] }).remainingPrincipalPaise, '100003');
  assert.equal(sum({ repayments: [{ ...row, principal: '1000.03' }] }).principalSettled, true);
});

test('enforces exact positive bounded amounts, aggregate overflow and no principal overpayment', () => {
  const large = sum({ debt: { ...debt, openingPrincipal: '90000000000000.00' },
    repayments: [{ ...row, principal: '89999999999999.99', interestAndFees: '0.01' }] });
  assert.equal(large.totalRecordedPaidPaise, MAX_PAISE.toString());
  assert.equal(large.remainingPrincipalPaise, '1');
  for (const openingPrincipal of ['0', '-1', '01', '1.001', '1e3', '1\n', '90000000000000.01', 1]) {
    assert.throws(() => sum({ debt: { ...debt, openingPrincipal } }));
  }
  for (const changes of [{ principal: '1000.04' }, { principal: '-1' }, { interestAndFees: '-0.01' },
    { principal: '0', interestAndFees: '0' }, { principal: '1e3' }, { interestAndFees: 1 }]) {
    assert.throws(() => sum({ repayments: [{ ...row, ...changes }] }));
  }
  assert.throws(() => sum({ debt: { ...debt, openingPrincipal: '90000000000000.00' },
    repayments: [{ ...row, principal: '90000000000000.00', interestAndFees: '.01' }] }));
  assert.throws(() => sum({ debt: { ...debt, openingPrincipal: '90000000000000.00' },
    repayments: [{ ...row, principal: '90000000000000.00', interestAndFees: '0.01' }] }));
  assert.throws(() => sum({ repayments: [{ ...row, principal: '0', interestAndFees: '90000000000000.00' }, second] }));
});

test('rejects mixed owner or debt reference, duplicate identities and unexpected input fields', () => {
  assert.throws(() => summarizeManualDebt(other, input));
  for (const changes of [{ workspaceId: other.workspaceId }, { userId: other.userId }, { debtId: second.id },
    { accountId: second.id }, { id: 'not-an-id' }]) {
    assert.throws(() => sum({ repayments: [{ ...row, ...changes }] }));
  }
  assert.throws(() => sum({ repayments: [row, row] }));
  assert.throws(() => sum({ debt: { ...debt, workspaceId: other.workspaceId } }));
  assert.throws(() => sum({ currency: 'USD' }));
});

test('requires actual calendar dates and all explicit rows within the inclusive as-of period', () => {
  for (const asOf of ['2026-02-30', '2026-13-01', '2026-01-01T00:00:00Z', '2025-12-31']) {
    assert.throws(() => sum({ asOf }));
  }
  for (const date of ['2025-12-31', '2026-03-02', '2026-02-29']) {
    assert.throws(() => sum({ repayments: [{ ...row, date }] }));
  }
  assert.equal(sum({ repayments: [{ ...row, date: debt.openingDate }, { ...second, date: input.asOf }] }).repaymentCount, 2);
  assert.equal(sum({ debt: { ...debt, openingDate: '2024-02-29' } }).repaymentCount, 2);
});

test('bounded history refuses partial totals and does not mutate caller input', () => {
  const repayments = Array.from({ length: MAX_MANUAL_REPAYMENTS }, (_, i) => ({
    ...row, id: '30000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'), principal: '0.01', interestAndFees: '0',
  }));
  const frozen = Object.freeze({ ...input, debt: Object.freeze({ ...debt }), repayments: Object.freeze(repayments.map(r => Object.freeze(r))) });
  assert.equal(summarizeManualDebt(owner, frozen).principalPaidPaise, '1000');
  assert.throws(() => sum({ repayments: [...repayments, second] }));
  assert.equal(frozen.repayments[0].principal, '0.01');
});
