import type { Pool } from 'pg';
import { z } from 'zod';
import { MAX_PAISE } from '../../shared/money.ts';
import { indiaCalendarDate } from '../../shared/planned-payments.ts';
import { nextMonthlyReminder, validReminderDate } from '../../shared/recurring-reminders.ts';
import type { ExpenseForecast, ForecastBucket, ForecastDays, ForecastItem, ForecastSource } from '../../shared/upcoming-expense-forecast.ts';
import { conflict } from '../error.ts';

export const forecastQuery = z.strictObject({ days: z.enum(['30', '60', '90']).default('30')
  .transform((value): ForecastDays => value === '30' ? 30 : value === '60' ? 60 : 90) });

type Source = ForecastItem & { dueDate: string; anchorDay: number | null };
type Occurrence = ForecastItem & { dueDate: string };
const sourceCap = 100;
const occurrenceCap = 500;

function throughDate(today: string, days: ForecastDays) {
  if (!validReminderDate(today)) throw new RangeError('Invalid forecast start date.');
  const [year, month, day] = today.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days - 1)).toISOString().slice(0, 10);
}

function group(items: Occurrence[]): ForecastBucket {
  items.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.source.localeCompare(b.source) || a.id.localeCompare(b.id));
  const dates: ForecastBucket['dates'] = [];
  let total = 0n;
  for (const { dueDate, ...item } of items) {
    const amount = BigInt(item.amountPaise);
    total += amount;
    const current = dates.at(-1);
    if (current?.dueDate === dueDate) {
      current.totalPaise = (BigInt(current.totalPaise) + amount).toString();
      current.items.push(item);
    } else {
      dates.push({ dueDate, totalPaise: item.amountPaise, items: [item] });
    }
  }
  return { totalPaise: total.toString(), dates };
}

export function buildForecast(rows: readonly Source[], days: ForecastDays, today: string): ExpenseForecast {
  const through = throughDate(today, days);
  const upcoming: Occurrence[] = [];
  const overdue: Occurrence[] = [];
  const sources: Record<ForecastSource, number> = { planned: 0, recurring: 0 };
  const ids = new Set<string>();
  for (const { id, title, source, amountPaise, dueDate, anchorDay } of rows) {
    if ((source !== 'planned' && source !== 'recurring') || !validReminderDate(dueDate)
        || !/^[1-9][0-9]{0,15}$/.test(amountPaise) || BigInt(amountPaise) > MAX_PAISE
        || (source === 'planned' ? anchorDay !== null
          : anchorDay === null || !Number.isInteger(anchorDay) || anchorDay < 1 || anchorDay > 31)
        || ids.has(source + ':' + id)) {
      conflict('forecast_unavailable', 'Forecast inputs are incomplete or invalid.');
    }
    ids.add(source + ':' + id);
    if (++sources[source] > sourceCap) conflict('forecast_limit', 'There are too many active entries to show a complete forecast.');
    const item = { id, title, source, amountPaise };
    if (dueDate < today) {
      overdue.push({ ...item, dueDate });
      continue;
    }
    for (let date: string | null = dueDate; date && date <= through;) {
      if (upcoming.length + overdue.length >= occurrenceCap) {
        conflict('forecast_limit', 'There are too many occurrences to show a complete forecast.');
      }
      upcoming.push({ ...item, dueDate: date });
      date = anchorDay === null ? null : nextMonthlyReminder(date, anchorDay);
    }
  }
  if (upcoming.length + overdue.length > occurrenceCap) conflict('forecast_limit', 'There are too many occurrences to show a complete forecast.');
  return { days, asOfDate: today, throughDate: through, upcoming: group(upcoming), overdue: group(overdue) };
}

export async function readExpenseForecast(pool: Pool, workspaceId: string, days: ForecastDays, at = new Date()) {
  const today = indiaCalendarDate(at);
  // Both sources are read in one statement snapshot. A sentinel row detects overflow in either collection.
  const { rows } = await pool.query<Source>(`(SELECT id, title, 'planned' AS source, amount_paise::text AS "amountPaise",
      to_char(due_date, 'YYYY-MM-DD') AS "dueDate", NULL::smallint AS "anchorDay"
    FROM planned_payments WHERE workspace_id = $1 AND status = 'planned' AND due_date <= $2::date
    ORDER BY due_date, id LIMIT $3)
    UNION ALL
    (SELECT id, title, 'recurring' AS source, amount_paise::text AS "amountPaise",
      to_char(next_due_date, 'YYYY-MM-DD') AS "dueDate", anchor_day AS "anchorDay"
    FROM recurring_reminders WHERE workspace_id = $1 AND archived_at IS NULL AND next_due_date <= $2::date
    ORDER BY next_due_date, id LIMIT $3)`, [workspaceId, throughDate(today, days), sourceCap + 1]);
  return buildForecast(rows, days, today);
}
