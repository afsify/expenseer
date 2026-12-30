import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { archiveGoal, createGoal, goalArchive, goalEdit, goalInput, goalProgress, readGoals, updateGoal } from '../server/m3/goals.ts';

const workspace = 'aaaaaaaa-0000-4000-8000-000000000001';
const id = 'aaaaaaaa-0000-4000-8000-000000000002';
const input = { title: 'Fictional trip', target: '100.01', saved: '40.00', targetDate: '2028-02-29' };
const row = { id, title: input.title, targetPaise: '10001', savedPaise: '4000', targetDate: input.targetDate, archived: false, version: 1 };

test('validates trimmed title, exact INR, date, and absence of client-selected workspace or account', () => {
  assert.deepEqual(goalInput.parse({ ...input, title: '  Fictional trip  ' }), input);
  assert.equal(goalInput.parse({ title: input.title, target: input.target, saved: '0' }).targetDate, null);
  for (const invalid of [{ title: '' }, { title: 'A\tB' }, { title: 'a'.repeat(81) }, { target: '0' }, { saved: '-0.01' },
    { target: '1.001' }, { saved: '9e3' }, { target: '90000000000000.01' }, { targetDate: '2027-02-29' },
    { targetDate: '2028-02-29T00:00:00Z' }, { workspaceId: workspace }, { accountId: id }, { archived: true }]) {
    assert.equal(goalInput.safeParse({ ...input, ...invalid }).success, false);
  }
  assert.equal(goalEdit.safeParse({ ...input, version: 0 }).success, false);
  assert.equal(goalArchive.safeParse({ version: 1, confirm: false }).success, false);
});

test('reports exact remaining paise and caps remaining at zero for exceeded targets', () => {
  assert.deepEqual(goalProgress(row), { ...row, remainingPaise: '6001', reached: false });
  const almost = { ...row, targetPaise: '9000000000000000', savedPaise: '8999999999999999' };
  assert.equal(goalProgress(almost).remainingPaise, '1');
  for (const savedPaise of ['10001', '10002']) {
    assert.deepEqual(goalProgress({ ...row, savedPaise }), { ...row, savedPaise, remainingPaise: '0', reached: true });
  }
});

test('reads one complete bounded workspace list including archived goals', async () => {
  const archived = { ...row, archived: true };
  const pool = (count: number) => ({ async query(sql: string, args: unknown[]) {
    assert.match(sql, /FROM savings_goals\s+WHERE workspace_id = \$1.*LIMIT \$2/s);
    assert.deepEqual(args, [workspace, 101]);
    return { rows: Array.from({ length: count }, () => archived) };
  } }) as unknown as Pool;
  assert.deepEqual(await readGoals(pool(1), workspace), { items: [{ ...archived, remainingPaise: '6001', reached: false }] });
  await assert.rejects(readGoals(pool(101), workspace), { code: 'goal_limit' });
});

test('creates with exact paise and checks the workspace cap before any insert', async () => {
  const client = (count: number) => ({ async query(sql: string, args: unknown[]) {
    if (sql.includes('count(*)')) {
      assert.match(sql, /FROM savings_goals WHERE workspace_id = \$1/);
      assert.deepEqual(args, [workspace]);
      return { rows: [{ count }] };
    }
    assert.equal(count, 99);
    assert.match(sql, /INSERT INTO savings_goals/);
    assert.match(String(args[1]), /^[0-9a-f-]{36}$/);
    assert.deepEqual(args, [workspace, args[1], 'Fictional trip', '10001', '4000', '2028-02-29']);
    return { rows: [{ ...row, id: args[1] }] };
  } }) as unknown as PoolClient;
  const created = await createGoal(client(99), workspace, input);
  assert.equal(created.remainingPaise, '6001');
  await assert.rejects(createGoal(client(100), workspace, input), { code: 'goal_limit' });
});

test('edit and archive enforce workspace, active status and version before writing', async () => {
  const client = (current: { archived: boolean; version: number } | undefined, operation?: 'edit' | 'archive') =>
    ({ async query(sql: string, args: unknown[]) {
      if (sql.includes('FOR UPDATE')) {
        assert.match(sql, /WHERE workspace_id = \$1 AND id = \$2/);
        assert.deepEqual(args, [workspace, id]);
        return { rows: current ? [current] : [] };
      }
      assert.ok(operation);
      assert.match(sql, /UPDATE savings_goals/);
      assert.match(sql, /WHERE workspace_id = \$1 AND id = \$2 AND version = \$3 AND archived_at IS NULL/);
      if (operation === 'archive') {
        assert.match(sql, /SET archived_at = now\(\)/);
        assert.deepEqual(args, [workspace, id, 1]);
        return { rows: [{ ...row, version: 2, archived: true }] };
      }
      assert.deepEqual(args, [workspace, id, 1, input.title, '10001', '10002', null]);
      return { rows: [{ ...row, version: 2, savedPaise: '10002', targetDate: null }] };
    } }) as unknown as PoolClient;
  const edit = { ...input, saved: '100.02', targetDate: null, version: 1 };
  for (const [current, code] of [[undefined, 'not_found'], [{ archived: true, version: 1 }, 'archived_goal'],
    [{ archived: false, version: 2 }, 'stale_version']] as const) {
    await assert.rejects(updateGoal(client(current), workspace, id, edit), { code });
    await assert.rejects(archiveGoal(client(current), workspace, id, 1), { code });
  }
  const current = { archived: false, version: 1 };
  assert.equal((await updateGoal(client(current, 'edit'), workspace, id, edit)).reached, true);
  const archived = await archiveGoal(client(current, 'archive'), workspace, id, 1);
  assert.equal(archived.archived, true);
  assert.equal(archived.version, 2);
});

test('wires goals through scoped commands and explicit local-only enablement', () => {
  const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const app = read('server/app.ts');
  assert.match(app, /!hosted && localTest && enableGoals && workspaceId && !isAdmin && plan === 'free'/);
  assert.match(app, /if \(!hosted && localTest && enableGoals\)/);
  assert.match(app, /readGoals\(pool, scope\(res\).workspaceId\)/);
  for (const action of ['create', 'update', 'archive']) {
    assert.ok(app.includes("command(req, res, 'goal." + action + "'"));
    assert.ok(app.includes(action + 'Goal(client, scope(res).workspaceId'));
  }
  assert.match(read('server/start.ts'), /enableGoals: config.localTest && process.env.EXPENSEER_M3_GOALS === '1'/);
  const ui = read('web/m3/Goals.tsx');
  assert.match(read('web/workspace.tsx'), /<Goals key=\{identity.csrfToken\}/);
  assert.match(ui, /!goal.archived &&/);
  assert.match(ui, /void send\(unresolved.current, true\)/);
  assert.match(ui, /do not read account balances, move money, or change your ledger/);
});
