export const CURRENCY = 'INR';
export const LOCALE = 'en-IN';
export const TIME_ZONE = 'Asia/Kolkata';
export const MAX_PAISE = 9_000_000_000_000_000n;
const groups = new Intl.NumberFormat(LOCALE, { maximumFractionDigits: 0 });

export function parseRupees(value: string): bigint {
  const match = /^(-?)(0|[1-9][0-9]{0,13})(?:\.([0-9]{1,2}))?$/.exec(value);
  if (!match || match[0] !== value) throw new RangeError('Enter rupees with up to two decimal places.');
  const magnitude = BigInt(match[2]) * 100n + BigInt((match[3] ?? '').padEnd(2, '0'));
  if (magnitude > MAX_PAISE) throw new RangeError('Amount exceeds the supported range.');
  return match[1] ? -magnitude : magnitude;
}

export function rupeeInput(paise: string | bigint): string {
  const value = BigInt(paise);
  const absolute = value < 0n ? -value : value;
  return (value < 0n ? '-' : '') + (absolute / 100n) + '.' + String(absolute % 100n).padStart(2, '0');
}

export function formatPaise(paise: string | bigint): string {
  const [integer, cents] = rupeeInput(paise).split('.');
  return (integer.startsWith('-') ? '−' : '') + '₹' + groups.format(BigInt(integer.replace('-', ''))) + '.' + cents;
}

const indiaMonth = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit' });

export function currentIndiaMonth(at = new Date()): string {
  const parts = indiaMonth.formatToParts(at);
  return parts.find(part => part.type === 'year')!.value + '-' + parts.find(part => part.type === 'month')!.value;
}

export function monthBounds(month: string): { start: string; end: string } {
  if (!/^20[0-9]{2}-(0[1-9]|1[0-2])$/.test(month)) throw new RangeError('Choose a month from 2000 through 2099.');
  const year = Number(month.slice(0, 4));
  const number = Number(month.slice(5));
  const next = number === 12 ? (year + 1) + '-01' : year + '-' + String(number + 1).padStart(2, '0');
  return {
    start: new Date(month + '-01T00:00:00+05:30').toISOString(),
    end: new Date(next + '-01T00:00:00+05:30').toISOString(),
  };
}

export function postingDateBounds(existing?: string) {
  const min = '2000-01-01T00:00';
  const max = '2099-12-31T23:59';
  return { min: existing && existing < min ? existing : min, max: existing && existing > max ? existing : max };
}

export function validLedgerDate(value: string): boolean {
  const match = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.exec(value);
  if (!match || match[0] !== value || !Number.isFinite(Date.parse(value))) return false;
  const year = Number(match[1]);
  const utcYear = new Date(value).getUTCFullYear();
  return year >= 1 && utcYear >= 1 && utcYear <= 9999
    && new Date(Date.UTC(year + 400, Number(match[2]), 0)).getUTCDate() >= Number(match[3]);
}