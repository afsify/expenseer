/**
 * M4 manual FX preview arithmetic. Separate from INR ledger and persistence.
 * A caller must resolve real currency codes and minor precision from an
 * approved currency catalogue before using this generic decimal contract.
 * The rate is an explicitly entered target-major-units per source-major-unit
 * decimal, not a current market quote. This never authorizes or posts a transfer.
 */
export type QuoteMinorDigits = 0 | 1 | 2 | 3;
export const MAX_QUOTE_MINOR = 9_000_000_000_000_000n;

function scale(digits: QuoteMinorDigits): bigint {
  if (digits !== 0 && digits !== 1 && digits !== 2 && digits !== 3) {
    throw new RangeError('Unsupported preview minor-unit precision.');
  }
  return 10n ** BigInt(digits);
}

function bounded(value: bigint): bigint {
  if (value < -MAX_QUOTE_MINOR || value > MAX_QUOTE_MINOR) {
    throw new RangeError('Manual quote amount exceeds preview bounds.');
  }
  return value;
}

/** Accept only exact decimal input, never locale separators, floating point or exponent notation. */
export function parseQuoteAmount(value: string, digits: QuoteMinorDigits): bigint {
  const factor = scale(digits);
  const match = /^(-?)(0|[1-9][0-9]{0,15})(?:\.([0-9]{1,3}))?$/.exec(value);
  if (!match || match[0] !== value || (match[3]?.length ?? 0) > digits) {
    throw new RangeError('Enter an exact decimal amount with the specified minor-unit precision.');
  }
  const minor = BigInt(match[2]) * factor + BigInt((match[3] ?? '').padEnd(digits, '0') || '0');
  return bounded(match[1] ? -minor : minor);
}

export function formatQuoteAmount(value: bigint, digits: QuoteMinorDigits): string {
  const factor = scale(digits);
  bounded(value);
  const absolute = value < 0n ? -value : value;
  const sign = value < 0n ? '-' : '';
  return sign + (absolute / factor) + (digits ? '.' + (absolute % factor).toString().padStart(digits, '0') : '');
}

function parseManualRate(rate: string) {
  const match = /^(0|[1-9][0-9]{0,8})(?:\.([0-9]{1,12}))?$/.exec(rate);
  if (!match || match[0] !== rate) throw new RangeError('Enter a positive decimal manual rate with up to 12 fractional digits.');
  const fraction = match[2] ?? '';
  const divisor = 10n ** BigInt(fraction.length);
  const numerator = BigInt(match[1]) * divisor + BigInt(fraction || '0');
  if (numerator <= 0n) throw new RangeError('Manual rate must be positive.');
  return { numerator, divisor };
}

export type ManualFxPreview = {
  sourceMinor: string;
  targetMinor: string;
  sourceAmount: string;
  targetAmount: string;
  sourceDigits: QuoteMinorDigits;
  targetDigits: QuoteMinorDigits;
  rateTargetMajorPerSourceMajor: string;
  rounded: boolean;
};

/**
 * Round exactly once, to the target minor unit, ties away from zero.
 * A returned rounded or zero amount is a preview only (no posting semantics).
 * No summing mixed-currency balances, implicit rate inversion, or Number
 * coercion is performed. The explicitly entered rate's direction is preserved.
 */
export function previewManualFx(input: Readonly<{
  sourceAmount: string;
  sourceDigits: QuoteMinorDigits;
  targetDigits: QuoteMinorDigits;
  rateTargetMajorPerSourceMajor: string;
}>): ManualFxPreview {
  const sourceFactor = scale(input.sourceDigits);
  const targetFactor = scale(input.targetDigits);
  const sourceMinor = parseQuoteAmount(input.sourceAmount, input.sourceDigits);
  const rate = parseManualRate(input.rateTargetMajorPerSourceMajor);
  const absolute = sourceMinor < 0n ? -sourceMinor : sourceMinor;
  const numerator = absolute * rate.numerator * targetFactor;
  const divisor = sourceFactor * rate.divisor;
  const remainder = numerator % divisor;
  const whole = numerator / divisor;
  const roundedAbsolute = whole + (remainder * 2n >= divisor ? 1n : 0n);
  const targetMinor = bounded(sourceMinor < 0n ? -roundedAbsolute : roundedAbsolute);
  return {
    sourceMinor: sourceMinor.toString(), targetMinor: targetMinor.toString(),
    sourceAmount: formatQuoteAmount(sourceMinor, input.sourceDigits),
    targetAmount: formatQuoteAmount(targetMinor, input.targetDigits),
    sourceDigits: input.sourceDigits, targetDigits: input.targetDigits,
    rateTargetMajorPerSourceMajor: input.rateTargetMajorPerSourceMajor,
    rounded: remainder !== 0n,
  };
}
