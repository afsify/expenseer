import assert from 'node:assert/strict';
import test from 'node:test';
import { createReportController } from '../web/m2/report-controller.ts';
import type { PoolClient } from 'pg';
import { reportingExclusionInput, setReportingExclusion } from '../server/m2/reporting-exclusions.ts';

const scope = { workspaceId: 'fictional-workspace', userId: 'fictional-owner' };
const row = { kind: 'expense', voided_at: null, version: 1, excluded: false };
test('uses strict versioned input and rejects injected ownership', () => {
  assert.equal(reportingExclusionInput.safeParse({ excluded: true, version: 1 }).success, true);
  assert.equal(reportingExclusionInput.safeParse({ excluded: true, version: 1, userId: scope.userId }).success, false);
});
test('changes only the posting version and appends an owner-scoped audit event', async () => {
  const calls: [string, unknown[]][] = [];
  const client = { async query(sql: string, args: unknown[]) {
    calls.push([sql, args]);
    return { rows: [row], rowCount: 1 };
  } } as unknown as PoolClient;
  assert.deepEqual(await setReportingExclusion(client, scope, 'fictional-posting', { excluded: true, version: 1 }),
    { excluded: true, version: 2, changed: true });
  assert.match(calls[1][0], /^UPDATE transactions SET version =/);
  assert.match(calls[2][0], /^INSERT INTO reporting_exclusion_events/);
  assert.deepEqual(calls[2][1], [scope.workspaceId, 'fictional-posting', 2, scope.userId, true]);
});
test('stale, foreign and ineligible records fail before writing, and a no-op preserves the version', async () => {
  for (const [current, code] of [[undefined, 'not_found'], [{ ...row, version: 2 }, 'stale_version'],
    [{ ...row, kind: 'income' }, 'reporting_exclusion_ineligible']] as const) {
    const client = { async query(sql: string) {
      assert.match(sql, /^SELECT/);
      return { rows: current ? [current] : [] };
    } } as unknown as PoolClient;
    await assert.rejects(setReportingExclusion(client, scope, 'fictional-posting', { excluded: true, version: 1 }), { code });
  }
  const client = { async query(sql: string) { assert.match(sql, /^SELECT/); return { rows: [row] }; } } as unknown as PoolClient;
  assert.deepEqual(await setReportingExclusion(client, scope, 'fictional-posting', { excluded: false, version: 1 }),
    { excluded: false, version: 1, changed: false });
});

test('report controller shows excluded totals even when every expense is excluded', async () => {
  const valid = { ok: true, incomePaise: '0', expensesPaise: '0', netFlowPaise: '0', groups: [] };
  const load = (metadata: unknown) => createReportController(async path => {
    const params = new URL(path, 'http://127.0.0.1').searchParams;
    return { ...valid, from: params.get('from'), to: params.get('to'), reportingExclusions: metadata };
  });
  const controller = load({ count: 1, amountPaise: '325' });
  controller.setDate('from', '2026-08-01');
  controller.setDate('through', '2026-08-01');
  await controller.submit();
  assert.equal(controller.getState().phase, 'ready');
  assert.deepEqual(controller.getState().report?.reportingExclusions, { count: 1, amountPaise: '325' });
  for (const invalid of [{ count: 5001, amountPaise: '325' }, { count: 1, amountPaise: '0' }, { count: 0, amountPaise: '325' }]) {
    const rejected = load(invalid);
    rejected.setDate('from', '2026-08-01');
    rejected.setDate('through', '2026-08-01');
    await rejected.submit();
    assert.equal(rejected.getState().phase, 'error');
    assert.equal(rejected.getState().report, undefined);
  }
});
