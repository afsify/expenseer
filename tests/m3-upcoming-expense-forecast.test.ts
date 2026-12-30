import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Pool } from 'pg';
import { buildForecast, forecastQuery, readExpenseForecast } from '../server/m3/upcoming-expense-forecast.ts';

const planned = { id: 'fictional-plan', title: 'Fictional plan', source: 'planned' as const, amountPaise: '201',
  dueDate: '2028-02-29', anchorDay: null };
const recurring = { id: 'fictional-reminder', title: 'Fictional reminder', source: 'recurring' as const,
  amountPaise: '1000', dueDate: '2028-02-29', anchorDay: 31 };

test('accepts only the supported date windows and rejects client dates, scope and repeated values', () => {
  assert.deepEqual(forecastQuery.parse({}), { days: 30 });
  for (const days of ['30', '60', '90']) assert.equal(forecastQuery.parse({ days }).days, Number(days));
  for (const invalid of [{ days: '31' }, { days: 60 }, { days: ['30', '90'] }, { days: '030' },
    { asOf: '2028-01-01' }, { workspaceId: 'foreign' }]) {
    assert.equal(forecastQuery.safeParse(invalid).success, false);
  }
});

test('groups chronological dates, includes today and the final day, and restores monthly anchor', () => {
  const result = buildForecast([recurring, { ...planned, id: 'outside', dueDate: '2028-04-29' },
    { ...planned, id: 'last', dueDate: '2028-04-28' }, planned], 60, '2028-02-29');
  assert.equal(result.throughDate, '2028-04-28');
  assert.deepEqual(result.upcoming.dates.map(group => [group.dueDate, group.totalPaise]),
    [['2028-02-29', '1201'], ['2028-03-31', '1000'], ['2028-04-28', '201']]);
  assert.deepEqual(result.upcoming.dates[0].items.map(item => item.source), ['planned', 'recurring']);
  assert.equal(result.upcoming.totalPaise, '2402');
  assert.deepEqual(result.overdue, { totalPaise: '0', dates: [] });
});

test('overdue entries are separate and no later dates are inferred from an overdue reminder', () => {
  const result = buildForecast([{ ...recurring, dueDate: '2026-01-31' },
    { ...planned, dueDate: '2028-02-28' }], 90, '2028-02-29');
  assert.deepEqual(result.overdue.dates.map(group => [group.dueDate, group.totalPaise]),
    [['2026-01-31', '1000'], ['2028-02-28', '201']]);
  assert.deepEqual(result.upcoming, { totalPaise: '0', dates: [] });
});

test('uses exact bigint paise, rejects invalid or duplicate sources and enforces the source cap', () => {
  const large = { ...planned, amountPaise: '9000000000000000' };
  const small = { ...planned, id: 'extra', amountPaise: '1' };
  assert.equal(buildForecast([large, small], 30, planned.dueDate).upcoming.totalPaise, '9000000000000001');
  for (const invalid of [{ ...planned, amountPaise: '-1' }, { ...planned, amountPaise: '9000000000000001' },
    { ...recurring, anchorDay: 32 }, { ...planned, dueDate: '2027-02-29' }]) {
    assert.throws(() => buildForecast([invalid], 30, planned.dueDate), { code: 'forecast_unavailable' });
  }
  assert.throws(() => buildForecast([planned, planned], 30, planned.dueDate), { code: 'forecast_unavailable' });
  const series = Array.from({ length: 100 }, (_, i) => ({ ...recurring, id: String(i), dueDate: '2027-01-31' }));
  const oneOff = Array.from({ length: 100 }, (_, i) => ({ ...planned, id: String(i), dueDate: '2027-01-31' }));
  const full = buildForecast([...series, ...oneOff], 90, '2027-01-31');
  assert.equal(full.upcoming.dates.reduce((total, group) => total + group.items.length, 0), 500);
  assert.throws(() => buildForecast([...series, { ...series[0], id: 'overflow' }], 90, '2027-01-31'), { code: 'forecast_limit' });
});

test('read uses one scoped read statement with source bounds and the server IST date', async () => {
  const workspace = 'aaaaaaaa-0000-4000-8000-000000000001';
  const pool = { async query(sql: string, args: unknown[]) {
    assert.match(sql, /FROM planned_payments WHERE workspace_id = \$1 AND status = 'planned' AND due_date <= \$2::date/);
    assert.match(sql, /FROM recurring_reminders WHERE workspace_id = \$1 AND archived_at IS NULL AND next_due_date <= \$2::date/);
    assert.equal((sql.match(/LIMIT \$3/g) ?? []).length, 2);
    assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|ledger_entries|transactions|accounts)\b/i);
    assert.deepEqual(args, [workspace, '2028-03-29', 101]);
    return { rows: [planned] };
  } } as unknown as Pool;
  const result = await readExpenseForecast(pool, workspace, 30, new Date('2028-02-28T18:30:00Z'));
  assert.equal(result.asOfDate, '2028-02-29');
  assert.equal(result.upcoming.totalPaise, '201');
});

test('forecast route is read-only, owner-scoped and gated by both prerequisites', () => {
  const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const app = read('server/app.ts');
  assert.match(app, /const forecastEnabled = !hosted && localTest && enableExpenseForecast && enablePlannedPayments && enableRecurringReminders/);
  assert.match(app, /forecastEnabled && workspaceId && !isAdmin && plan === 'free'/);
  const routes = app.split('if (forecastEnabled) {')[1]?.split('api.use(privateApi)')[0];
  assert.ok(routes);
  assert.match(routes, /privateApi.get\('\/expense-forecast'/);
  assert.match(routes, /check\(forecastQuery, req.query\)/);
  assert.match(routes, /readExpenseForecast\(pool, scope\(res\).workspaceId, days\)/);
  assert.doesNotMatch(routes, /command\(|privateApi\.(post|patch|delete)\(/);
  assert.match(read('web/workspace.tsx'), /<ExpenseForecast key=\{identity.csrfToken\}/);
});
