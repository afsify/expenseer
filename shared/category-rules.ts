import type { Category, Direction, TransactionKind } from './contracts.ts';

export type CategoryRule = { id: string; name: string; needle: string; kind: Direction; categoryId: string; version: number };

export function suggestCategory(notes: string, kind: TransactionKind, rules: readonly CategoryRule[], categories: readonly Category[]) {
  if (kind === 'transfer') return undefined;
  const text = notes.toLowerCase();
  const matches = new Set(rules.filter(rule => rule.kind === kind && rule.needle.trim() &&
    text.includes(rule.needle.trim().toLowerCase())).map(rule => rule.categoryId));
  const active = categories.filter(category => category.kind === kind && !category.archivedAt && matches.has(category.id));
  return active.length === 1 ? active[0] : undefined;
}
