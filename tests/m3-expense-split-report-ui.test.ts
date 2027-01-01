import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createReportController, reportRange } from '../web/m2/report-controller.ts';

const dates = { from: '2026-06-17', through: '2026-06-17' };
const id = (n: number) => 'aaaaaaaa-0000-4000-8000-' + String(n).padStart(12, '0');
const group = (n: number, count: number) => ({ categoryId: id(n), categoryName: 'Fictional category ' + n,
  kind: 'expense', count, amountPaise: String(count) });
function report(groups: ReturnType<typeof group>[], aware?: unknown) {
  const expensesPaise = groups.reduce((sum, item) => sum + BigInt(item.amountPaise), 0n).toString();
  return { ok: true, ...reportRange(dates), groups, incomePaise: '0', expensesPaise, netFlowPaise: expensesPaise === '0' ? '0' : '-' + expensesPaise,
    ...(aware === undefined ? {} : { allocationAware: aware }) };
}
async function load(value: unknown) {
  const controller = createReportController(async () => value);
  controller.setDate('from', dates.from);
  controller.setDate('through', dates.through);
  await controller.submit();
  return controller.getState();
}
test('allocation-aware reports may count one split in multiple categories without inflating monetary totals', async () => {
  const groups = [group(1, 3000), group(2, 2001)];
  const state = await load(report(groups, true));
  assert.equal(state.phase, 'ready');
  assert.equal(state.report?.allocationAware, true);
  assert.equal(state.report?.expensesPaise, '5001');
  assert.equal((await load(report(groups))).phase, 'error');
  assert.equal((await load(report(groups, false))).phase, 'error');
  assert.equal((await load(report(groups, 'true'))).phase, 'error');
});
test('ordinary limit stays 5000 and allocation-aware contribution count remains bounded', async () => {
  assert.equal((await load(report([group(1, 5000)]))).phase, 'ready');
  assert.equal((await load(report([group(1, 5001)], true))).phase, 'error');
  assert.equal((await load(report(Array.from({ length: 8 }, (_, i) => group(i + 1, 5000)), true))).phase, 'ready');
  assert.equal((await load(report(Array.from({ length: 9 }, (_, i) => group(i + 1, 5000)), true))).phase, 'error');
  const wrong = { ...report([group(1, 2), group(2, 3)], true), expensesPaise: '6' };
  assert.equal((await load(wrong)).phase, 'error');
});
test('allocation-aware capability remains derived from the strict existing synthetic owner guard', () => {
  const src = readFileSync(new URL('../server/app.ts', import.meta.url), 'utf8');
  assert.match(src, /const allocationAware = await isSyntheticSplitOwner\(req, res\);/);
  assert.match(src, /res\.json\(allocationAware \? \{ \.\.\.report, allocationAware: true \} : report\);/);
  assert.match(src, /if \(!protectFixtureSplits \|\| req\.socket\.remoteAddress !== '127\.0\.0\.1'\) return false;/);
  assert.match(src, /if \(!hosted && enableCategoryReports\) \{/);
});
