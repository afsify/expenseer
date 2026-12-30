import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { closePlannedPayment, createPlannedPayment, plannedPaymentClose, plannedPaymentEdit,
  plannedPaymentInput, readPlannedPayments, updatePlannedPayment } from '../server/m3/planned-payments.ts';
import { indiaCalendarDate, paymentStatusLabel } from '../shared/planned-payments.ts';
import type { PlannedPayment } from '../shared/planned-payments.ts';

const workspace = 'aaaaaaaa-0000-4000-8000-000000000001';
const id = 'aaaaaaaa-0000-4000-8000-000000000002';
const draft = { title: 'Fictional planned expense', amount: '12.05', dueDate: '2028-02-29', note: 'Manual reminder' };
const row: PlannedPayment = { id, title: draft.title, amountPaise: '1205', dueDate: draft.dueDate,
  note: draft.note, status: 'planned', version: 1 };

test('strict input validates exact rupees, real dates, note limits and forbidden fields', () => {
  assert.deepEqual(plannedPaymentInput.parse({ ...draft, title: '  Fictional planned expense  ' }), draft);
  assert.equal(plannedPaymentInput.parse({ title: draft.title, amount: draft.amount, dueDate: draft.dueDate }).note, '');
  for (const invalid of [{ title: ' ' }, { title: 'ab\tcd' }, { amount: '0' }, { amount: '-1' }, { amount: '1.001' },
    { dueDate: '2027-02-29' }, { dueDate: '2028-02-29T00:00:00Z' }, { note: 'x'.repeat(301) },
    { workspaceId: workspace }, { accountId: id }, { status: 'completed' }]) {
    assert.equal(plannedPaymentInput.safeParse({ ...draft, ...invalid }).success, false);
  }
  assert.equal(plannedPaymentEdit.safeParse({ ...draft, version: 0 }).success, false);
  assert.equal(plannedPaymentClose.safeParse({ version: 1, status: 'planned' }).success, false);
});

test('overdue rolls over at IST midnight for open plans only', () => {
  const before = indiaCalendarDate(new Date('2028-02-29T18:29:59Z'));
  const after = indiaCalendarDate(new Date('2028-02-29T18:30:00Z'));
  assert.deepEqual([before, after], ['2028-02-29', '2028-03-01']);
  assert.equal(paymentStatusLabel(row, before), 'Planned');
  assert.equal(paymentStatusLabel(row, after), 'Overdue');
  assert.equal(paymentStatusLabel({ ...row, status: 'completed' }, after), 'Completed');
  assert.equal(paymentStatusLabel({ ...row, status: 'cancelled' }, after), 'Cancelled');
});

test('reads a complete, bounded list using only the trusted workspace', async () => {
  const pool = (count: number) => ({ async query(sql: string, args: unknown[]) {
    assert.match(sql, /FROM planned_payments WHERE workspace_id = \$1[\s\S]+LIMIT \$2/);
    assert.deepEqual(args, [workspace, 101]);
    return { rows: Array.from({ length: count }, () => row) };
  } }) as unknown as Pool;
  assert.deepEqual(await readPlannedPayments(pool(1), workspace), { items: [row] });
  await assert.rejects(readPlannedPayments(pool(101), workspace), { code: 'plan_limit' });
});

test('writes only a workspace planning record with exact paise and enforces the cap', async () => {
  const client = (count: number) => ({ async query(sql: string, args: unknown[]) {
    if (sql.startsWith('SELECT count')) {
      assert.match(sql, /FROM planned_payments WHERE workspace_id = \$1/);
      assert.deepEqual(args, [workspace]);
      return { rows: [{ count }] };
    }
    assert.equal(count, 99);
    assert.match(sql, /^INSERT INTO planned_payments\b/);
    assert.match(String(args[1]), /^[0-9a-f-]{36}$/);
    assert.deepEqual(args, [workspace, args[1], draft.title, '1205', draft.dueDate, draft.note]);
    return { rows: [row] };
  } }) as unknown as PoolClient;
  assert.deepEqual(await createPlannedPayment(client(99), workspace, draft), row);
  await assert.rejects(createPlannedPayment(client(100), workspace, draft), { code: 'plan_limit' });
});

test('edit and terminal transitions check workspace, state and version before touching only the plans table', async () => {
  const client = (current: Pick<PlannedPayment, 'status' | 'version'> | undefined,
    next?: 'planned' | 'completed' | 'cancelled') => ({ async query(sql: string, args: unknown[]) {
    if (sql.includes('FOR UPDATE')) {
      assert.match(sql, /FROM planned_payments WHERE workspace_id = \$1 AND id = \$2/);
      assert.deepEqual(args, [workspace, id]);
      return { rows: current ? [current] : [] };
    }
    assert.ok(next);
    assert.match(sql, /^UPDATE planned_payments\b/);
    assert.match(sql, /WHERE workspace_id = \$1 AND id = \$2 AND version = \$3 AND status = 'planned'/);
    assert.deepEqual(args, next === 'planned'
      ? [workspace, id, 1, draft.title, '1205', draft.dueDate, draft.note] : [workspace, id, 1, next]);
    return { rows: [{ ...row, status: next, version: 2 }] };
  } }) as unknown as PoolClient;
  const edit = { ...draft, version: 1 };
  const completed = { version: 1, status: 'completed' } as const;
  for (const [current, code] of [[undefined, 'not_found'], [{ status: 'completed', version: 1 }, 'plan_closed'],
    [{ status: 'cancelled', version: 1 }, 'plan_closed'], [{ status: 'planned', version: 2 }, 'stale_version']] as const) {
    await assert.rejects(updatePlannedPayment(client(current), workspace, id, edit), { code });
    await assert.rejects(closePlannedPayment(client(current), workspace, id, completed), { code });
  }
  assert.equal((await updatePlannedPayment(client(row, 'planned'), workspace, id, edit)).version, 2);
  for (const status of ['completed', 'cancelled'] as const) {
    assert.deepEqual(await closePlannedPayment(client(row, status), workspace, id, { version: 1, status }),
      { ...row, status, version: 2 });
  }
});

test('routes use local owner commands and remain separate from the ledger and exports', () => {
  const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const app = read('server/app.ts');
  assert.match(app, /!hosted && localTest && enablePlannedPayments && workspaceId && !isAdmin && plan === 'free'/);
  const routes = app.split('if (!hosted && localTest && enablePlannedPayments) {')[1]?.split('api.use(privateApi)')[0];
  assert.ok(routes);
  assert.match(routes, /readPlannedPayments\(pool, scope\(res\).workspaceId\)/);
  for (const operation of ['create', 'update', 'close']) {
    assert.ok(routes.includes("command(req, res, 'plan." + operation + "'"));
    assert.ok(routes.includes(operation + 'PlannedPayment(client, scope(res).workspaceId'));
  }
  const forbidden = /\b(?:transactions|ledger_entries|accounts|readPersonalCsv|createTransaction|formatPersonalCsv)\b/;
  assert.doesNotMatch(routes, forbidden);
  assert.doesNotMatch(read('server/m3/planned-payments.ts'), forbidden);
  assert.doesNotMatch(read('server/m2/personal-export.ts'), /planned_payments|readPlannedPayments/);
  assert.match(read('server/start.ts'), /enablePlannedPayments: config.localTest && process.env.EXPENSEER_M3_PLANNED_PAYMENTS === '1'/);
  assert.match(read('web/workspace.tsx'), /<PlannedPayments key=\{identity.csrfToken\}/);
  assert.match(read('web/m3/PlannedPayments.tsx'), /void send\(unresolved.current, true\)/);
});
