import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { archiveReminder, completeReminder, createReminder, readReminders, reminderArchive,
  reminderComplete, reminderInput } from '../server/m3/recurring-reminders.ts';
import { nextMonthlyReminder } from '../shared/recurring-reminders.ts';
import type { RecurringReminder } from '../shared/recurring-reminders.ts';

const workspace = 'aaaaaaaa-0000-4000-8000-000000000001';
const id = 'aaaaaaaa-0000-4000-8000-000000000002';
const draft = { title: 'Fictional monthly expense', amount: '12.05', firstDueDate: '2028-01-31', note: 'Manual reminder' };
const row: RecurringReminder = { id, title: draft.title, amountPaise: '1205', note: draft.note, anchorDay: 31,
  nextDueDate: draft.firstDueDate, lastCompletedDueDate: null, archived: false, version: 1 };

test('monthly civil-date arithmetic retains anchors through clamping and year rollover', () => {
  for (const anchor of [29, 30, 31]) {
    const first = '2027-01-' + anchor;
    assert.equal(nextMonthlyReminder(first, anchor), '2027-02-28');
    assert.equal(nextMonthlyReminder('2027-02-28', anchor), '2027-03-' + anchor);
  }
  assert.equal(nextMonthlyReminder('2028-01-31', 31), '2028-02-29');
  assert.equal(nextMonthlyReminder('2028-12-31', 31), '2029-01-31');
  assert.equal(nextMonthlyReminder('2028-03-31', 31), '2028-04-30');
  assert.equal(nextMonthlyReminder('2099-12-31', 31), null);
  assert.throws(() => nextMonthlyReminder('2027-02-29', 31), RangeError);
  assert.throws(() => nextMonthlyReminder('2028-01-31', 32), RangeError);
});

test('strict reminder inputs reject invalid amounts and dates, untrusted scopes and scheduler fields', () => {
  assert.deepEqual(reminderInput.parse({ ...draft, title: '  Fictional monthly expense  ' }), draft);
  assert.equal(reminderInput.parse({ title: draft.title, amount: draft.amount, firstDueDate: draft.firstDueDate }).note, '');
  for (const invalid of [{ title: ' ' }, { amount: '0' }, { amount: '1.001' }, { firstDueDate: '2027-02-29' },
    { firstDueDate: '2028-01-31T00:00:00Z' }, { note: 'x'.repeat(301) }, { workspaceId: workspace },
    { accountId: id }, { anchorDay: 2 }, { schedule: 'daily' }]) {
    assert.equal(reminderInput.safeParse({ ...draft, ...invalid }).success, false);
  }
  assert.equal(reminderComplete.safeParse({ version: 0, dueDate: draft.firstDueDate }).success, false);
  assert.equal(reminderArchive.safeParse({ version: 1, confirm: false }).success, false);
});

test('list and create are workspace-scoped, capped and use exact paise and the first-date anchor', async () => {
  const pool = (count: number) => ({ async query(sql: string, args: unknown[]) {
    assert.match(sql, /FROM recurring_reminders WHERE workspace_id = \$1[\s\S]+LIMIT \$2/);
    assert.deepEqual(args, [workspace, 101]);
    return { rows: Array.from({ length: count }, () => row) };
  } }) as unknown as Pool;
  const client = (count: number) => ({ async query(sql: string, args: unknown[]) {
    if (sql.startsWith('SELECT count')) {
      assert.match(sql, /FROM recurring_reminders WHERE workspace_id = \$1/);
      assert.deepEqual(args, [workspace]);
      return { rows: [{ count }] };
    }
    assert.equal(count, 99);
    assert.match(sql, /^INSERT INTO recurring_reminders\b/);
    assert.match(String(args[1]), /^[0-9a-f-]{36}$/);
    assert.deepEqual(args, [workspace, args[1], draft.title, '1205', draft.note, 31, draft.firstDueDate]);
    return { rows: [row] };
  } }) as unknown as PoolClient;
  assert.deepEqual(await readReminders(pool(1), workspace), { items: [row] });
  await assert.rejects(readReminders(pool(101), workspace), { code: 'reminder_limit' });
  assert.deepEqual(await createReminder(client(99), workspace, draft), row);
  await assert.rejects(createReminder(client(100), workspace, draft), { code: 'reminder_limit' });
});

test('completion advances exactly one occurrence and archive changes only reminder state', async () => {
  const next = { ...row, lastCompletedDueDate: row.nextDueDate, nextDueDate: '2028-02-29', version: 2 };
  const archived = { ...row, archived: true, version: 2 };
  const client = (action: 'advance' | 'archive') => ({ async query(sql: string, args: unknown[]) {
    if (sql.endsWith('FOR UPDATE')) {
      assert.match(sql, /WHERE workspace_id = \$1 AND id = \$2 FOR UPDATE/);
      assert.deepEqual(args, [workspace, id]);
      return { rows: [row] };
    }
    assert.match(sql, /^UPDATE recurring_reminders\b/);
    assert.match(sql, /WHERE workspace_id = \$1 AND id = \$2 AND version = \$3 AND archived_at IS NULL/);
    if (action === 'advance') {
      assert.match(sql, /SET last_completed_due_date = next_due_date, next_due_date = \$4, version = version \+ 1/);
      assert.deepEqual(args, [workspace, id, 1, '2028-02-29']);
      return { rows: [next] };
    }
    assert.match(sql, /SET archived_at = now\(\), version = version \+ 1/);
    assert.deepEqual(args, [workspace, id, 1]);
    return { rows: [archived] };
  } }) as unknown as PoolClient;
  assert.deepEqual(await completeReminder(client('advance'), workspace, id, { version: 1, dueDate: row.nextDueDate }), next);
  assert.equal(nextMonthlyReminder(next.nextDueDate, next.anchorDay), '2028-03-31');
  assert.deepEqual(await archiveReminder(client('archive'), workspace, id, 1), archived);
});

test('foreign, archived, stale and unsupported occurrences fail before any update', async () => {
  for (const [current, dueDate, code] of [
    [undefined, row.nextDueDate, 'not_found'],
    [{ ...row, archived: true }, row.nextDueDate, 'reminder_archived'],
    [{ ...row, version: 2 }, row.nextDueDate, 'stale_version'],
    [row, '2028-02-29', 'stale_version'],
    [{ ...row, nextDueDate: '2099-12-31' }, '2099-12-31', 'reminder_date_limit'],
  ] as const) {
    const client = { async query(sql: string, args: unknown[]) {
      assert.match(sql, /FROM recurring_reminders WHERE workspace_id = \$1 AND id = \$2 FOR UPDATE$/);
      assert.deepEqual(args, [workspace, id]);
      return { rows: current ? [current] : [] };
    } } as unknown as PoolClient;
    await assert.rejects(completeReminder(client, workspace, id, { version: 1, dueDate }), { code });
  }
});

test('application routes keep local owner gating, command scoping and financial data separate', () => {
  const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const app = read('server/app.ts');
  assert.match(app, /!hosted && localTest && enableRecurringReminders && workspaceId && !isAdmin && plan === 'free'/);
  const routes = app.split('if (!hosted && localTest && enableRecurringReminders) {')[1]?.split('api.use(privateApi)')[0];
  assert.ok(routes);
  assert.match(routes, /readReminders\(pool, scope\(res\).workspaceId\)/);
  for (const operation of ['create', 'complete', 'archive']) {
    assert.ok(routes.includes("command(req, res, 'reminder." + operation + "'"));
    assert.ok(routes.includes(operation + 'Reminder(client, scope(res).workspaceId'));
  }
  const financial = /\b(?:transactions|ledger_entries|accounts|readPersonalCsv|createTransaction)\b/;
  assert.doesNotMatch(routes, financial);
  assert.doesNotMatch(read('server/m3/recurring-reminders.ts'), financial);
  assert.doesNotMatch(read('server/m2/personal-export.ts'), /recurring_reminders|readReminders/);
  assert.match(read('server/start.ts'), /enableRecurringReminders: config.localTest && process.env.EXPENSEER_M3_RECURRING_REMINDERS === '1'/);
  assert.match(read('web/workspace.tsx'), /<RecurringReminders key=\{identity.csrfToken\}/);
  assert.match(read('web/m3/RecurringReminders.tsx'), /void send\(unresolved.current, true\)/);
});
