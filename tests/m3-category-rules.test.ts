import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { suggestCategory } from '../shared/category-rules.ts';
import { categoryRuleChange, categoryRuleInput } from '../server/m3/category-rules.ts';
import type { Category } from '../shared/contracts.ts';
const a: Category = { id: 'a', name: 'Fictional A', kind: 'expense', archivedAt: null, version: 1 };
const b: Category = { ...a, id: 'b', name: 'Fictional B' };
const rule = { id: 'r', name: 'Fictional rule', needle: 'tea.*', kind: 'expense' as const, categoryId: a.id, version: 1 };

test('matches literal case-insensitive text and coalesces matching rules for the same category', () => {
  assert.equal(suggestCategory('TEA.* bought', 'expense', [rule, { ...rule, id: 's' }], [a]), a);
  assert.equal(suggestCategory('tea bought', 'expense', [rule], [a]), undefined);
});

test('abstains on different active destinations, transfers and inactive or wrong-kind categories', () => {
  assert.equal(suggestCategory('tea.*', 'expense', [rule, { ...rule, categoryId: b.id }], [a, b]), undefined);
  assert.equal(suggestCategory('tea.*', 'transfer', [rule], [a]), undefined);
  assert.equal(suggestCategory('tea.*', 'expense', [rule], [{ ...a, archivedAt: '2026-01-01' }]), undefined);
  assert.equal(suggestCategory('tea.*', 'expense', [rule], [{ ...a, kind: 'income' }]), undefined);
});

test('rule commands reject arbitrary properties, regex switches and invalid versions', () => {
  const input = { name: rule.name, needle: rule.needle, kind: rule.kind, categoryId: 'aaaaaaaa-0000-4000-8000-000000000001' };
  assert.equal(categoryRuleInput.safeParse(input).success, true);
  for (const extra of [{ regex: true }, { workspaceId: input.categoryId }, { needle: ' ' }, { kind: 'transfer' }]) {
    assert.equal(categoryRuleInput.safeParse({ ...input, ...extra }).success, false);
  }
  assert.equal(categoryRuleChange.safeParse({ action: 'remove', version: 0, confirm: true }).success, false);
});

test('suggestion acceptance is a draft-only button and rule routes use the workspace command boundary', () => {
  const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  assert.match(read('web/m3/CategorySuggestion.tsx'), /type="button".*onClick=\{\(\) => onAccept\(suggested.id\)\}/);
  const app = read('server/app.ts');
  assert.match(app, /!hosted && localTest && enableCategoryRules && workspaceId/);
  assert.match(app, /command\(req, res, 'category-rule.create'/);
  assert.match(app, /command\(req, res, 'category-rule.change'/);
  assert.doesNotMatch(read('server/m3/category-rules.ts'), /\b(?:transactions|ledger_entries|createTransaction)\b/);
});
