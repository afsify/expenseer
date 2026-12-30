import { z } from 'zod';
import { accountKinds, directions, transactionKinds } from '../shared/contracts.ts';
import { monthBounds, parseRupees, validLedgerDate } from '../shared/money.ts';
import { check } from './error.ts';
import { tokenPattern } from './security.ts';

export const identifier = z.uuid();
const name = z.string().trim().min(1).max(80).refine(value => [...value].every(character => { const code = character.charCodeAt(0); return code >= 32 && code !== 127; }), 'Enter a name without control characters.');
const email = z.string().trim().toLowerCase().max(254).pipe(z.email());
const password = z.string().min(12).max(128);
const token = z.string().regex(tokenPattern, 'Enter the local verification or reset code.');
const version = z.number().int().min(1).max(2147483647);
const occurredAt = z.string().refine(validLedgerDate, 'Enter a valid date and time with a time-zone offset.');
const amount = (positive: boolean) => z.string().refine(value => {
  try {
    const paise = parseRupees(value);
    return !positive || paise > 0n;
  } catch {
    return false;
  }
}, positive ? 'Enter a positive INR amount with up to two decimal places.' : 'Enter a valid INR opening balance.');

export const registration = z.strictObject({ name, email, password });
export const loginInput = z.strictObject({ email, password: z.string().min(1).max(128) });
export const emailInput = z.strictObject({ email });
export const verification = z.strictObject({ token });
export const passwordReset = z.strictObject({ token, password });
export const preferences = z.strictObject({ showArchivedAccounts: z.boolean() });
export const accountInput = z.strictObject({ name, kind: z.enum(accountKinds), opening: amount(false) });
export const accountPatch = accountInput.partial().extend({ version, archived: z.boolean().optional() })
  .refine(value => Object.keys(value).length > 1, 'Provide a field to update.');
export const categoryInput = z.strictObject({ name, kind: z.enum(directions) });
export const categoryPatch = z.strictObject({ name: name.optional(), archived: z.boolean().optional(), version })
  .refine(value => Object.keys(value).length > 1, 'Provide a field to update.');

const postingFields = {
  accountId: identifier, amount: amount(true), occurredAt,
  notes: z.string().trim().max(500).refine(value => !value.includes('\0'), 'Notes cannot include a null character.').default(''),
};
const posting = z.discriminatedUnion('kind', [
  z.strictObject({ ...postingFields, kind: z.literal('income'), categoryId: identifier }),
  z.strictObject({ ...postingFields, kind: z.literal('expense'), categoryId: identifier }),
  z.strictObject({ ...postingFields, kind: z.literal('transfer'), destinationId: identifier }),
]).refine(value => value.kind !== 'transfer' || value.accountId !== value.destinationId, {
  path: ['destinationId'], message: 'Choose two different accounts.',
});
export const postingInput = posting;
export const postingPatch = z.strictObject({ version, transaction: posting });
export const voidInput = z.strictObject({ version, confirm: z.literal(true) });

const yearMonth = z.string().refine(value => {
  try { monthBounds(value); return true; } catch { return false; }
}, 'Choose a month from 2000 through 2099.');
export const dashboardQuery = z.strictObject({ month: yearMonth.optional() });

const cursor = z.strictObject({ at: occurredAt, id: identifier });
const historyQuery = z.strictObject({
  accountId: identifier.optional(), categoryId: identifier.optional(), kind: z.enum(transactionKinds).optional(),
  from: occurredAt.optional(), to: occurredAt.optional(), search: z.string().trim().min(1).max(120).optional(),
  includeVoided: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  limit: z.string().regex(/^(?:100|[1-9]\d?)$/).default('25').transform(Number).pipe(z.number().max(100)),
  cursor: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/).optional(),
}).refine(value => !value.from || !value.to || Date.parse(value.from) < Date.parse(value.to), 'The end time must follow the start time.');

export function historyFilters(input: unknown) {
  const filters = check(historyQuery, input);
  let decoded: unknown;
  if (filters.cursor) {
    try {
      decoded = JSON.parse(Buffer.from(filters.cursor, 'base64url').toString('utf8'));
    } catch {
      decoded = null;
    }
  }
  return { ...filters, cursor: filters.cursor ? check(cursor, decoded) : undefined };
}