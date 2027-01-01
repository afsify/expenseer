import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { initialSplitDraft, reviewSplitDraft, splitDraftCategories } from '../web/m3/split-allocation-draft.ts';
import type { DraftCategory } from '../web/m3/split-allocation-draft.ts';

const id = (tail: number) => 'aaaaaaaa-0000-4000-8000-' + String(tail).padStart(12, '0');
const expense = { kind: 'expense', amountPaise: '203', voidedAt: null };
const a: DraftCategory = { id: id(1), name: 'Fictional groceries', kind: 'expense', archivedAt: null };
const b: DraftCategory = { id: id(2), name: 'Fictional travel', kind: 'expense', archivedAt: null };
const categories = [a, b];
const valid = [{ categoryId: a.id, amount: '1.03' }, { categoryId: b.id, amount: '1.00' }];

test('draft state copies allocations as exact rupees and an empty split starts with two blank lines', () => {
  const committed = [{ categoryId: a.id, amountPaise: '103' }, { categoryId: b.id, amountPaise: '100' }];
  const draft = initialSplitDraft(committed);
  assert.deepEqual(draft, valid);
  draft[0].amount = '2.00';
  assert.equal(committed[0].amountPaise, '103');
  assert.deepEqual(initialSplitDraft([]), [{ categoryId: '', amount: '' }, { categoryId: '', amount: '' }]);
});

test('exact decimal amounts add to the original paise without floating point loss', () => {
  const review = reviewSplitDraft(expense, valid, categories);
  assert.deepEqual(review, { valid: true, remainingPaise: '0', message: 'Draft totals match. No changes have been saved.',
    allocations: [{ categoryId: a.id, amountPaise: '103' }, { categoryId: b.id, amountPaise: '100' }] });
  assert.equal(reviewSplitDraft(expense, [valid[0], { ...valid[1], amount: '0.99' }], categories).remainingPaise, '1');
  assert.equal(reviewSplitDraft(expense, [valid[0], { ...valid[1], amount: '1.01' }], categories).remainingPaise, '-1');
  const large = reviewSplitDraft({ ...expense, amountPaise: '9000000000000000' },
    [{ categoryId: a.id, amount: '89999999999999.99' }, { categoryId: b.id, amount: '0.01' }], categories);
  assert.equal(large.valid, true);
  assert.equal(large.remainingPaise, '0');
});

test('malformed, incomplete, nonpositive, mismatched and out-of-range amounts cannot be valid', () => {
  for (const amount of ['0', '-1.00', '0.001', '1e2', '01.00', ' 1.00', '1.00\n', '90000000000000.01']) {
    assert.equal(reviewSplitDraft(expense, [valid[0], { ...valid[1], amount }], categories).valid, false);
  }
  const incomplete = reviewSplitDraft(expense, [valid[0], { categoryId: '', amount: '' }], categories);
  assert.equal(incomplete.valid, false);
  assert.equal(incomplete.remainingPaise, '100');
  assert.equal(reviewSplitDraft(expense, [valid[0], { ...valid[1], amount: '1.01' }], categories).valid, false);
  assert.equal(reviewSplitDraft(expense, [valid[0], { ...valid[1], amount: '0.99' }], categories).valid, false);
});

test('two to eight unique active expense categories are required and historical drafts cannot mutate', () => {
  assert.equal(reviewSplitDraft(expense, [valid[0]], categories).valid, false);
  assert.equal(reviewSplitDraft(expense, Array.from({ length: 9 }, () => valid[0]), categories).valid, false);
  assert.equal(reviewSplitDraft(expense, [valid[0], { ...valid[1], categoryId: a.id }], categories).valid, false);
  assert.equal(reviewSplitDraft(expense, valid, [a, { ...b, kind: 'income' }]).valid, false);
  assert.equal(reviewSplitDraft(expense, valid, [a, { ...b, archivedAt: '2026-06-17T06:30:00Z' }]).valid, false);
  assert.equal(reviewSplitDraft(expense, valid, [a]).valid, false);
  assert.equal(reviewSplitDraft({ ...expense, voidedAt: '2026-06-17T06:30:00Z' }, valid, categories).valid, false);
  assert.equal(reviewSplitDraft({ ...expense, kind: 'income' }, valid, categories).valid, false);
  for (const count of [2, 8]) {
    const rows = Array.from({ length: count }, (_, index) => ({ categoryId: id(index + 1), amount: '0.01' }));
    const all = rows.map((row, index) => ({ ...a, id: row.categoryId, name: 'Fictional category ' + index }));
    assert.equal(reviewSplitDraft({ ...expense, amountPaise: String(count) }, rows, all).valid, true);
  }
});

test('category read enforces exact IDs, names and archived metadata, excluding income categories', () => {
  const archived = { ...b, archivedAt: '2026-06-17T06:30:00Z' };
  assert.deepEqual(splitDraftCategories({ items: [a, archived, { ...b, id: id(3), kind: 'income' }] }), [a, archived]);
  for (const value of [{ items: [a, { ...b, name: '' }] }, { items: [a, a] }, { items: [{ ...a, id: 'invalid' }] },
    { items: [{ ...a, archivedAt: 4 }] }, { items: [{ ...a, kind: 'transfer' }] }, { items: null }]) {
    assert.throws(() => splitDraftCategories(value), /could not be verified/);
  }
});

test('draft interface is limited to a current editable preview with validated explicit submission', () => {
  const source = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const panel = source('web/m3/ExpenseSplitPanel.tsx');
  const draft = source('web/m3/ExpenseSplitDraft.tsx');
  assert.match(panel, /draftKey === key && current\.data\.editable\s*\? <ExpenseSplitDraft key=\{key\}/);
  assert.match(panel, /cancel=\{\(\) => setDraftKey\(null\)\}/);
  assert.match(panel, /current\.data\.editable && <button[^>]*.*Edit split draft/);
  assert.match(draft, /api<unknown>\('\/categories', \{ signal: controller\.signal \}\)/);
  assert.match(draft, /return \(\) => controller\.abort\(\)/);
  assert.match(draft, /Draft preview/);
  assert.match(draft, /disabled=\{busy \|\| review\?\.valid !== true\}/);
  assert.match(draft, /if \(review\?\.valid === true\) save\(review\.allocations\)/);
  assert.match(draft, /Cancel split draft/);
  assert.doesNotMatch(draft, /\bmethod\s*:|Idempotency-Key|localStorage|sessionStorage|indexedDB|type="submit"|<form\b/);
});
