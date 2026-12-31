import assert from 'node:assert/strict';
import test from 'node:test';
import type { Pool } from 'pg';
import { categoryReport } from '../server/m2/category-report.ts';
import { readCategoryReport } from '../server/m2/category-query.ts';
import { readBudgets } from '../server/m3/budgets.ts';

const id = (n: number) => 'aaaaaaaa-0000-4000-8000-00000000000' + n;
const from = '2026-08-01T00:00:00+05:30';
const to = '2026-09-01T00:00:00+05:30';
const ordinary = { id: id(1), kind: 'expense' as const, categoryId: id(4), categoryName: 'Fictional original',
  amountPaise: '325', occurredAt: from, voidedAt: null };
const parts = [{ categoryId: id(5), categoryName: 'Fictional five', amountPaise: '200' },
  { categoryId: id(6), categoryName: 'Fictional six', amountPaise: '125' }];
const split = { ...ordinary, id: id(2), allocations: parts };
const scope = { workspaceId: id(7), userId: id(8) };

test('split lines replace the original category once and preserve totals, void and half-open boundaries', () => {
  const report = categoryReport([ordinary, split, { ...split, id: id(3), occurredAt: to },
    { ...split, id: id(9), voidedAt: from }], from, to);
  assert.ok(report.ok);
  assert.equal(report.expensesPaise, '650');
  assert.equal(report.netFlowPaise, '-650');
  assert.deepEqual(report.groups.map(group => [group.categoryId, group.amountPaise, group.count]),
    [[id(4), '325', 1], [id(5), '200', 1], [id(6), '125', 1]]);
  for (const allocations of [[], [parts[0], { ...parts[1], amountPaise: '126' }],
    [parts[0], { ...parts[1], categoryId: parts[0].categoryId }]]) {
    assert.deepEqual(categoryReport([{ ...split, allocations }], from, to), { ok: false, code: 'invalid_row', index: 0 });
  }
});

test('report exclusion removes the whole split, once, and rejects cross-workspace rows', async () => {
  const pool = (workspaceId: string) => ({ async query(sql: string, args: unknown[]) {
    assert.deepEqual(args, [scope.workspaceId, from, to, 5001]);
    assert.match(sql, /a.workspace_id = t.workspace_id AND a.transaction_id = t.id/);
    assert.match(sql, /e.workspace_id = t.workspace_id AND e.transaction_id = t.id/);
    return { rows: [{ ...ordinary, workspaceId }, { ...split, workspaceId, excluded: true }] };
  } }) as unknown as Pool;
  const report = await readCategoryReport(pool(scope.workspaceId), scope, { from, to }, true, true);
  assert.equal(report.expensesPaise, '325');
  assert.ok('reportingExclusions' in report);
  assert.deepEqual(report.reportingExclusions, { count: 1, amountPaise: '325' });
  assert.deepEqual(report.groups.map(group => group.categoryId), [ordinary.categoryId]);
  await assert.rejects(readCategoryReport(pool(id(9)), scope, { from, to }, true, true),
    { code: 'report_snapshot_unavailable' });
});

test('default report and budgets need no split-table grants and preserve response shapes', async () => {
  const pool = { async query(sql: string) {
    assert.doesNotMatch(sql, /expense_category_splits|expense_category_allocations/);
    return { rows: [] };
  } } as unknown as Pool;
  assert.equal((await readCategoryReport(pool, scope, { from, to })).expensesPaise, '0');
  assert.deepEqual(await readBudgets(pool, scope.workspaceId, '2026-08'), { month: '2026-08', items: [] });
});

test('budget split SQL is tenant-scoped and half-open with no reporting exclusion predicate', async () => {
  const pool = { async query(sql: string, args: unknown[]) {
    assert.match(sql, /s.workspace_id = t.workspace_id AND s.transaction_id = t.id/);
    assert.match(sql, /t.workspace_id = a.workspace_id AND t.id = a.transaction_id/);
    assert.match(sql, /a.workspace_id = b.workspace_id AND a.category_id = b.category_id/);
    assert.equal((sql.match(/t.occurred_at >= \$3 AND t.occurred_at < \$4/g) ?? []).length, 2);
    assert.equal((sql.match(/t.voided_at IS NULL/g) ?? []).length, 2);
    assert.doesNotMatch(sql, /reporting_exclusion_events/);
    assert.deepEqual(args, [scope.workspaceId, '2026-08', '2026-07-31T18:30:00.000Z', '2026-08-31T18:30:00.000Z']);
    return { rows: [{ categoryId: id(5), categoryName: 'Fictional archived budget', archived: true,
      version: 1, limitPaise: '300', spentPaise: '200' }] };
  } } as unknown as Pool;
  const result = await readBudgets(pool, scope.workspaceId, '2026-08', true);
  assert.deepEqual(result.items.map(row => [row.archived, row.spentPaise, row.remainingPaise]), [[true, '200', '100']]);
});
