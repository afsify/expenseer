import assert from 'node:assert/strict';
import test from 'node:test';
import { currentIndiaMonth, formatPaise, monthBounds, parseRupees, postingDateBounds, rupeeInput, validLedgerDate } from '../shared/money.ts';
import { demo } from '../web/demo.ts';

test('date bounds preserve existing API postings outside the web entry range', () => {
  const defaults = postingDateBounds();
  assert.deepEqual(defaults, { min: '2000-01-01T00:00', max: '2099-12-31T23:59' });
  for (const date of ['1999-12-31T12:00', '2100-01-01T12:00']) {
    assert.equal(validLedgerDate(date + ':00+05:30'), true);
    assert.ok(date < defaults.min || date > defaults.max);
    const bounds = postingDateBounds(date);
    assert.ok(bounds.min <= date && date <= bounds.max);
  }
});

test('rupees parse deterministically into integer paise', () => {
  assert.equal(parseRupees('0.10') + parseRupees('0.2'), 30n);
  assert.equal(parseRupees('-0.01'), -1n);
  assert.equal(parseRupees('90000000000000.00'), 9_000_000_000_000_000n);
  for (const input of ['90000000000000.01', '0.001', ' 1', '1\n', '1e2', '+1', '1,200', '.5', 'Infinity', '01', '1.']) {
    assert.throws(() => parseRupees(input), RangeError, input);
  }
});

test('INR formatting preserves large, grouped, negative decimal values', () => {
  assert.equal(formatPaise('-1'), '−₹0.01');
  assert.equal(formatPaise('123456709'), '₹12,34,567.09');
  assert.equal(formatPaise('900719925474099312'), '₹9,00,71,99,25,47,40,993.12');
  assert.equal(rupeeInput('-100'), '-1.00');
});

test('India month boundaries are half-open across year rollover', () => {
  assert.deepEqual(monthBounds('2026-12'), { start: '2026-11-30T18:30:00.000Z', end: '2026-12-31T18:30:00.000Z' });
  assert.equal(currentIndiaMonth(new Date('2026-05-31T18:29:59Z')), '2026-05');
  assert.equal(currentIndiaMonth(new Date('2026-05-31T18:30:00Z')), '2026-06');
  assert.throws(() => monthBounds('2026-13'), RangeError);
  assert.equal(validLedgerDate('2024-02-29T19:22:31+05:30'), true);
  assert.equal(validLedgerDate('2026-02-29T19:22:31+05:30'), false);
  assert.equal(validLedgerDate('2026-06-12T19:22:31'), false);
});

test('fictional demo reconciles the specified reference example', () => {
  assert.deepEqual(demo.accounts.map(account => account.balancePaise), ['150000', '4700000', '-200000']);
  assert.deepEqual([demo.assetsPaise, demo.liabilitiesPaise, demo.netBalancePaise], ['4850000', '200000', '4650000']);
  assert.deepEqual([demo.incomePaise, demo.expensesPaise, demo.netFlowPaise], ['3000000', '550000', '2450000']);
});