import assert from 'node:assert/strict';
import test from 'node:test';
import { migrationHealth } from '../server/migration-readiness.ts';

const foundation = '001_foundation.sql';
const ledger = '002_ledger.sql';
const labels = '003_transaction_labels.sql';
const budgets = '004_monthly_budgets.sql';
const goals = '005_savings_goals.sql';
const plans = '006_planned_payments.sql';
const reminders = '007_recurring_reminders.sql';
const templates = '008_transaction_templates.sql';
const savedFilters = '009_saved_history_filters.sql';
const categoryRules = '010_category_rules.sql';
const reportingExclusions = '011_reporting_exclusions.sql';
const expenseSplits = '012_expense_category_splits.sql';
const unavailable = {
  status: 503,
  body: { error: {
    code: 'database_unavailable', message: 'The local database is unavailable. Check the server configuration and migrations.',
  } },
};

function withApplied(...names: string[]) {
  return migrationHealth(async () => ({ rows: names.map(name => ({ name })) }));
}

test('health is ready when all required migration names are recorded', async () => {
  const queries: string[] = [];
  const health = await migrationHealth(async sql => {
    queries.push(sql);
    return { rows: [{ name: foundation }, { name: ledger }, { name: labels }, { name: budgets }, { name: goals }, { name: plans }, { name: reminders }, { name: templates }, { name: savedFilters }, { name: categoryRules }, { name: reportingExclusions }, { name: expenseSplits }] };
  });
  assert.deepEqual(queries, ['SELECT name FROM expenseer_migrations']);
  assert.deepEqual(health, { status: 200, body: { status: 'ok', milestone: 'M1' } });
});

test('an empty migration table is unavailable', async () => {
  assert.deepEqual(await withApplied(), unavailable);
});

test('an absent required migration makes health unavailable', async () => {
  assert.deepEqual(await withApplied(foundation, ledger, labels, budgets, goals, plans, reminders, templates, savedFilters, categoryRules, reportingExclusions), unavailable);
});

test('a recorded latest migration cannot mask a missing earlier migration', async () => {
  assert.deepEqual(await withApplied(ledger, labels, budgets, goals, plans, reminders, templates, savedFilters, categoryRules, reportingExclusions, expenseSplits), unavailable);
});

test('unrelated migration names cannot mask missing required names', async () => {
  assert.deepEqual(await withApplied(ledger, '003_unrelated.sql'), unavailable);
});

test('a failed migration query returns a generic unavailable response', async () => {
  const health = await migrationHealth(async () => { throw new Error('Synthetic internal database error'); });
  assert.deepEqual(health, unavailable);
});
