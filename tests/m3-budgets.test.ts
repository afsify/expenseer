import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { budgetInput, budgetQuery, readBudgets, saveBudget } from '../server/m3/budgets.ts';

const id = (n: number) => 'aaaaaaaa-0000-4000-8000-' + String(n).padStart(12, '0');
const input = { month: '2026-06', categoryId: id(2), limit: '0.01', version: 2 };

test('validates month, signedness, decimal precision and caller-supplied workspace fields', () => {
  assert.ok(budgetInput.safeParse(input).success);
  for (const overrides of [{ month: '2026-13' }, { month: '2026-6' }, { limit: '0' }, { limit: '-1' },
    { limit: '1.001' }, { workspaceId: id(3) }]) assert.ok(!budgetInput.safeParse({ ...input, ...overrides }).success);
  assert.ok(!budgetQuery.safeParse({ month: '2026-06', workspaceId: id(3) }).success);
});

test('reads exact usage from scoped active expenses in the half-open IST month', async () => {
  const pool = { async query(sql: string, args: unknown[]) {
    assert.match(sql, /t.workspace_id = b.workspace_id/);
    assert.match(sql, /t.kind = 'expense' AND t.voided_at IS NULL/);
    assert.match(sql, /t.occurred_at >= \$3 AND t.occurred_at < \$4/);
    assert.deepEqual(args, [id(1), input.month, '2026-05-31T18:30:00.000Z', '2026-06-30T18:30:00.000Z']);
    return { rows: [{ categoryId: id(2), categoryName: 'Fictional travel', archived: true,
      version: 2, limitPaise: '9000000000000000', spentPaise: '9000000000000001' }] };
  } } as unknown as Pool;
  const result = await readBudgets(pool, id(1), input.month);
  assert.equal(result.items[0].remainingPaise, '-1');
  assert.equal(result.items[0].overBudget, true);
  assert.equal(result.items[0].archived, true);
});

test('rejects foreign, archived and stale targets and uses exact paise for a valid update', async () => {
  for (const [category, update, error] of [
    [undefined, undefined, 'not_found'], [{ archived_at: new Date(0) }, undefined, 'archived_category'],
    [{ archived_at: null }, undefined, 'stale_version'], [{ archived_at: null }, { version: 3 }, null],
  ] as const) {
    const client = { async query(sql: string, args: unknown[]) {
      if (sql.includes('FOR UPDATE')) {
        assert.deepEqual(args, [id(1), id(2)]);
        assert.match(sql, /workspace_id = \$1 AND id = \$2 AND kind = 'expense'/);
        return { rows: category ? [category] : [] };
      }
      assert.match(sql, /WHERE workspace_id=\$1 AND month=\$2 AND category_id=\$3 AND version=\$5/);
      assert.deepEqual(args, [id(1), input.month, id(2), '1', 2]);
      return { rows: update ? [update] : [] };
    } } as unknown as PoolClient;
    if (error) await assert.rejects(saveBudget(client, id(1), input), { code: error });
    else assert.deepEqual(await saveBudget(client, id(1), input), { version: 3 });
  }
});

test('routes and UI retain owner gating, workspace command handling and session isolation', () => {
  const read = (p: string) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
  const app = read('server/app.ts');
  assert.match(app, /!hosted && enableBudgets && workspaceId && !isAdmin && plan === 'free'/);
  assert.match(app, /const budgets = await readBudgets\(pool, scope\(res\)\.workspaceId, month, allocationAware\);/);
  assert.match(app, /const allocationAware = await isSyntheticSplitOwner\(req, res\);\s*const budgets = await readBudgets/);
  assert.match(app, /res\.json\(allocationAware \? \{ \.\.\.budgets, allocationAware: true \} : budgets\);/);
  assert.match(app, /if \(!protectFixtureSplits \|\| req\.socket\.remoteAddress !== '127\.0\.0\.1'\) return false;/);
  assert.match(read('web/m3/Budgets.tsx'), /budgets\.data\.allocationAware === true/);
  assert.match(app, /command\(req, res, 'budget.save', input, client => saveBudget\(client, scope\(res\).workspaceId/);
  assert.match(read('web/workspace.tsx'), /<Budgets key=\{identity.csrfToken\}/);
  assert.match(read('web/m3/Budgets.tsx'), /!item.archived && <form/);
});
