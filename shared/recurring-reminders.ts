import { validLedgerDate } from './money.ts';

export type RecurringReminder = {
  id: string; title: string; amountPaise: string; note: string; anchorDay: number; nextDueDate: string;
  lastCompletedDueDate: string | null; archived: boolean; version: number;
};

export function validReminderDate(value: string) {
  return value.length === 10 && /^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/.test(value)
    && validLedgerDate(value + 'T00:00:00+05:30');
}

export function nextMonthlyReminder(dueDate: string, anchorDay: number): string | null {
  if (!validReminderDate(dueDate) || !Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31) {
    throw new RangeError('Invalid monthly reminder date or anchor.');
  }
  const [year, month] = dueDate.split('-').map(Number);
  const nextYear = month === 12 ? year + 1 : year;
  if (nextYear > 2099) return null;
  const nextMonth = month === 12 ? 1 : month + 1;
  const lastDay = new Date(Date.UTC(nextYear, nextMonth, 0)).getUTCDate();
  return [nextYear, String(nextMonth).padStart(2, '0'), String(Math.min(anchorDay, lastDay)).padStart(2, '0')].join('-');
}
