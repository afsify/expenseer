import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('category split panel is reachable only from a marked expense detail and is read only', () => {
  const forms = source('web/forms.tsx');
  const panel = source('web/m3/ExpenseSplitPanel.tsx');
  assert.match(forms, /item\.syntheticCloneSource === true && item\.kind === 'expense' &&\s*<ExpenseSplitPanel key=\{id\}/);
  assert.match(panel, /api<unknown>\('\/transactions\/' \+ id \+ '\/expense-category-split', \{ signal: controller\.signal \}\)/);
  assert.match(panel, /state\.allocations\.length\s*\? categoryLabels\(await api<unknown>\('\/categories', \{ signal: controller\.signal \}\)/);
  assert.doesNotMatch(panel, /\bmethod\s*:|\bcsrf\s*:|Idempotency-Key|localStorage|sessionStorage|indexedDB|document\.cookie/);
});

test('split panel hides stale results and checks exact stored allocation amounts and category identity', () => {
  const panel = source('web/m3/ExpenseSplitPanel.tsx');
  assert.match(panel, /JSON\.stringify\(\[id, detailVersion, amountPaise, voidedAt, revision, attempt\]\)/);
  assert.match(panel, /result\.key === key \? result : undefined/);
  assert.match(panel, /return \(\) => controller\.abort\(\)/);
  assert.match(panel, /if \(!controller\.signal\.aborted\) setResult\(\{ key, data:/);
  assert.match(panel, /if \(!controller\.signal\.aborted\) setResult\(\{ key, error:/);
  assert.match(panel, /value\.version !== detailVersion \|\| value\.editable !== \(voidedAt === null\)/);
  assert.match(panel, /total \+= BigInt\(row\.amountPaise\)/);
  assert.match(panel, /total !== BigInt\(amountPaise\)/);
  assert.match(panel, /row\.id === allocation\.categoryId/);
  assert.match(panel, /name: category\.name, archived: category\.archivedAt !== null/);
  assert.match(panel, /<Money value=\{allocation\.amountPaise\} \/>/);
  assert.match(panel, /No category split/);
});
