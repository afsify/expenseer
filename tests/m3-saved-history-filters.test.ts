import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import { historyFilterParams } from '../shared/history-filter-form.ts';
import { changeSavedFilter, createSavedFilter, readSavedFilterForApply, readSavedFilters,
  savedFilterChange, savedFilterCreate, savedHistoryFilters } from '../server/m3/saved-history-filters.ts';
import { historyFilters } from '../server/validation.ts';

const id = (n: number) => 'aaaaaaaa-0000-4000-8000-00000000000' + n;
const scope = { workspaceId: id(1), userId: id(2) };
const filterId = id(3);
const filters = { accountId: id(4), categoryId: id(5), from: '2028-02-29', to: '2028-02-29',
  search: 'Fictional lunch', kind: 'expense' as const, includeVoided: true };
const entry = { id: filterId, name: 'Fictional filter', version: 1 };

test('saved filters reuse the authorized history query and its inclusive IST calendar dates', () => {
  assert.deepEqual(savedHistoryFilters.parse(filters), filters);
  const query = historyFilters(Object.fromEntries(historyFilterParams(filters)));
  assert.equal(query.from, '2028-02-29T00:00:00+05:30');
  assert.equal(query.to, '2028-03-01T00:00:00+05:30');
  assert.equal(query.includeVoided, true);
  assert.equal(query.search, filters.search);
  assert.equal(query.accountId, filters.accountId);
  assert.equal(query.categoryId, filters.categoryId);
  for (const invalid of [{ workspaceId: id(9) }, { cursor: 'Cursor' }, { limit: '100' }, { labelId: id(8) },
    { kind: 'unknown' }, { from: '2027-02-29' }, { to: '2028-02-28' }, { search: 'x'.repeat(121) }]) {
    assert.equal(savedHistoryFilters.safeParse({ ...filters, ...invalid }).success, false);
  }
  assert.equal(savedFilterCreate.safeParse({ name: '  ', filters }).success, false);
  assert.equal(savedFilterChange.safeParse({ action: 'remove', version: 1, confirm: false }).success, false);
});

test('owner listing is bounded and does not return saved search text', async () => {
  const pool = (count: number) => ({ async query(sql: string, args: unknown[]) {
    assert.match(sql, /^SELECT id, name, version FROM saved_history_filters/);
    assert.match(sql, /WHERE workspace_id = \$1 AND user_id = \$2[\s\S]+LIMIT \$3/);
    assert.deepEqual(args, [scope.workspaceId, scope.userId, 11]);
    return { rows: Array.from({ length: count }, () => entry) };
  } }) as unknown as Pool;
  assert.deepEqual(await readSavedFilters(pool(1), scope), { items: [entry] });
  await assert.rejects(readSavedFilters(pool(11), scope), { code: 'saved_filter_limit' });
});

test('apply uses one read-only snapshot and fails closed on foreign, stale or archived references', async () => {
  for (const [row, active, code] of [[{ filters }, true, null], [{ filters }, false, 'saved_filter_reference'],
    [undefined, false, 'not_found']] as const) {
    const calls: string[] = [];
    const pool = { async connect() { return {
      async query(sql: string, args: unknown[]) {
        calls.push(sql);
        if (sql.startsWith('SELECT filters')) {
          assert.match(sql, /WHERE workspace_id = \$1 AND user_id = \$2 AND id = \$3/);
          assert.deepEqual(args, [scope.workspaceId, scope.userId, filterId]);
          return { rows: row ? [row] : [] };
        }
        if (sql.startsWith('SELECT')) {
          assert.match(sql, /FROM accounts WHERE workspace_id = \$1 AND id = \$2 AND archived_at IS NULL/);
          assert.match(sql, /FROM categories WHERE workspace_id = \$1 AND id = \$3 AND archived_at IS NULL/);
          assert.deepEqual(args, [scope.workspaceId, filters.accountId, filters.categoryId]);
          return { rows: [{ account_ok: active, category_ok: true }] };
        }
        return { rows: [] };
      },
      release() {},
    }; } } as unknown as Pool;
    if (code) await assert.rejects(readSavedFilterForApply(pool, scope, filterId), { code });
    else assert.deepEqual(await readSavedFilterForApply(pool, scope, filterId), { filters });
    assert.equal(calls[0], 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    assert.equal(calls.at(-1), code ? 'ROLLBACK' : 'COMMIT');
    assert.ok(calls.every(sql => /^(BEGIN|SELECT|COMMIT|ROLLBACK)\b/.test(sql)));
  }
});

test('create checks the owner workspace references and cap before writing only the filter preference', async () => {
  const client = (active: boolean, count: number, exists = false) => ({ async query(sql: string, args: unknown[]) {
    if (sql.includes('FROM accounts')) {
      assert.deepEqual(args, [scope.workspaceId, filters.accountId, filters.categoryId]);
      return { rows: [{ account_ok: true, category_ok: active }] };
    }
    assert.ok(active);
    if (sql.includes('count(*)')) {
      assert.deepEqual(args, [scope.workspaceId, scope.userId]);
      return { rows: [{ count }] };
    }
    assert.equal(count, 9);
    assert.match(sql, /^INSERT INTO saved_history_filters/);
    assert.match(String(args[2]), /^[a-f0-9-]{36}$/);
    assert.deepEqual(args, [scope.workspaceId, scope.userId, args[2], entry.name, JSON.stringify(filters)]);
    return { rows: exists ? [] : [entry] };
  } }) as unknown as PoolClient;
  const input = { name: entry.name, filters };
  assert.deepEqual(await createSavedFilter(client(true, 9), scope, input), entry);
  await assert.rejects(createSavedFilter(client(false, 9), scope, input), { code: 'saved_filter_reference' });
  await assert.rejects(createSavedFilter(client(true, 10), scope, input), { code: 'saved_filter_limit' });
  await assert.rejects(createSavedFilter(client(true, 9, true), scope, input), { code: 'saved_filter_name' });
});

test('rename and removal use the scoped versioned row and cannot change transaction data', async () => {
  const client = (current: number | undefined, action?: 'rename' | 'remove') => ({ async query(sql: string, args: unknown[]) {
    const key = [scope.workspaceId, scope.userId, filterId];
    if (sql.endsWith('FOR UPDATE')) {
      assert.match(sql, /WHERE workspace_id = \$1 AND user_id = \$2 AND id = \$3/);
      assert.deepEqual(args, key);
      return { rows: current === undefined ? [] : [{ version: current }] };
    }
    assert.ok(action);
    if (action === 'remove') {
      assert.match(sql, /^DELETE FROM saved_history_filters /);
      assert.deepEqual(args, key);
      return { rows: [] };
    }
    assert.match(sql, /^UPDATE saved_history_filters AS target[\s\S]+other.user_id = \$2/);
    assert.deepEqual(args, [...key, 'Renamed']);
    return { rows: [{ ...entry, name: 'Renamed', version: 2 }] };
  } }) as unknown as PoolClient;
  const rename = { action: 'rename', version: 1, name: 'Renamed' } as const;
  const remove = { action: 'remove', version: 1, confirm: true } as const;
  await assert.rejects(changeSavedFilter(client(undefined), scope, filterId, rename), { code: 'not_found' });
  await assert.rejects(changeSavedFilter(client(2), scope, filterId, remove), { code: 'stale_version' });
  assert.deepEqual(await changeSavedFilter(client(1, 'rename'), scope, filterId, rename), { ...entry, name: 'Renamed', version: 2 });
  assert.deepEqual(await changeSavedFilter(client(1, 'remove'), scope, filterId, remove), { id: filterId, removed: true });
});

test('routes reuse owner command security and applying a preset only updates Activity query state', () => {
  const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const app = read('server/app.ts');
  assert.match(app, /!hosted && localTest && enableSavedHistoryFilters && workspaceId && !isAdmin && plan === 'free'/);
  const routes = app.split('if (!hosted && localTest && enableSavedHistoryFilters) {')[1]?.split('api.use(privateApi)')[0];
  assert.ok(routes);
  assert.match(routes, /readSavedFilterForApply\(pool, scope\(res\), id\(req\)\)/);
  assert.match(routes, /command\(req, res, 'saved-filter.create'/);
  assert.match(routes, /command\(req, res, 'saved-filter.change'/);
  assert.doesNotMatch(routes, /createTransaction|readPersonalCsv/);
  const ui = read('web/workspace.tsx');
  assert.match(ui, /setQuery\(historyFilterParams\(filters\).toString\(\)\)/);
  assert.match(ui, /key=\{identity.csrfToken\} revision=\{revision\} select=\{select\}/);
  assert.doesNotMatch(read('web/m3/SavedHistoryFilters.tsx'), /localStorage|sessionStorage|indexedDB/);
});
