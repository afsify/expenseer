import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_QUOTE_MINOR, formatQuoteAmount, parseQuoteAmount, previewManualFx } from '../shared/m4/manual-fx.ts';
import type { QuoteMinorDigits } from '../shared/m4/manual-fx.ts';
import { MAX_PAISE, parseRupees, rupeeInput } from '../shared/money.ts';

test('manual quote decimal arithmetic is exact for 0 through 3 minor digits, independent of INR', () => {
  for (const [digits, amount, minor, canonical] of [
    [0, '17', 17n, '17'], [1, '-1.2', -12n, '-1.2'],
    [2, '0.1', 10n, '0.10'], [3, '0.001', 1n, '0.001'],
    [2, '-0.00', 0n, '0.00'], [3, '9000000000000', MAX_QUOTE_MINOR, '9000000000000.000'],
  ] as const) {
    assert.equal(parseQuoteAmount(amount, digits), minor);
    assert.equal(formatQuoteAmount(minor, digits), canonical);
  }
  assert.equal(parseRupees('90000000000000.00'), MAX_PAISE);
  assert.equal(rupeeInput('-1'), '-0.01');
  assert.equal(parseQuoteAmount('90000000000000.00', 2), MAX_QUOTE_MINOR);
});

test('manual rate direction and distinct precisions produce exact target minor units without float', () => {
  const result = previewManualFx({ sourceAmount: '12.05', sourceDigits: 2, targetDigits: 3,
    rateTargetMajorPerSourceMajor: '2.50' });
  assert.deepEqual(result, { sourceMinor: '1205', targetMinor: '30125', sourceAmount: '12.05', targetAmount: '30.125',
    sourceDigits: 2, targetDigits: 3, rateTargetMajorPerSourceMajor: '2.50', rounded: false });
  assert.equal(previewManualFx({ sourceAmount: '3', sourceDigits: 0, targetDigits: 2,
    rateTargetMajorPerSourceMajor: '0.125' }).targetMinor, '38');
  assert.equal(previewManualFx({ sourceAmount: '1.2', sourceDigits: 1, targetDigits: 0,
    rateTargetMajorPerSourceMajor: '2.5' }).targetMinor, '3');
  const high = previewManualFx({ sourceAmount: '90000000000000.00', sourceDigits: 2, targetDigits: 2,
    rateTargetMajorPerSourceMajor: '0.999999999999' });
  assert.equal(high.targetMinor, '8999999999991000');
  assert.equal(high.rounded, false);
});

test('target precision rounds once, symmetric half-away-from-zero, exposes rounded zero', () => {
  for (const [sourceAmount, rate, minor, rounded] of [
    ['1', '0.0049', '0', true], ['1', '0.005', '1', true],
    ['1', '0.0051', '1', true], ['1', '0.0100', '1', false],
    ['-1', '0.0049', '0', true], ['-1', '0.005', '-1', true],
    ['-1', '0.0051', '-1', true], ['0', '0.005', '0', false],
  ] as const) {
    const result = previewManualFx({ sourceAmount, sourceDigits: 0, targetDigits: 2,
      rateTargetMajorPerSourceMajor: rate });
    assert.equal(result.targetMinor, minor);
    assert.equal(result.rounded, rounded);
  }
  const precise = previewManualFx({ sourceAmount: '1.005', sourceDigits: 3, targetDigits: 2,
    rateTargetMajorPerSourceMajor: '1' });
  assert.equal(precise.targetAmount, '1.01');
  assert.equal(precise.rounded, true);
});

test('rejects malformed amounts, rates, unsupported precision and overflow', () => {
  for (const v of ['+1', '01', '1e2', '1.0001', '1.', '.5', ' 1', '1\n', '1,000', 'Infinity', '90000000000000.01']) {
    assert.throws(() => parseQuoteAmount(v, 2), RangeError);
  }
  for (const digits of [-1, 0.5, 4, 99]) {
    assert.throws(() => parseQuoteAmount('1', digits as QuoteMinorDigits), RangeError);
  }
  assert.throws(() => parseQuoteAmount('1.0', 0), RangeError);
  assert.throws(() => formatQuoteAmount(MAX_QUOTE_MINOR + 1n, 2), RangeError);
  const quote = (rateTargetMajorPerSourceMajor: string) => previewManualFx({ sourceAmount: '90000000000000.00',
    sourceDigits: 2, targetDigits: 2, rateTargetMajorPerSourceMajor });
  for (const rate of ['0', '0.000', '-1', '+1', '1e-2', '0.0000000000001', '1\n', '01', '1,2', '1000000000', '2']) {
    assert.throws(() => quote(rate), RangeError);
  }
});
