import type { Category, TransactionKind } from '../../shared/contracts.ts';
import { suggestCategory } from '../../shared/category-rules.ts';
import type { CategoryRule } from '../../shared/category-rules.ts';
import { useRequest } from '../api.ts';

export function CategorySuggestion({ notes, kind, categories, onAccept }: {
  notes: string; kind: TransactionKind; categories: Category[]; onAccept: (id: string) => void;
}) {
  const rules = useRequest<{ items: CategoryRule[] }>('/category-rules');
  const suggested = rules.data && suggestCategory(notes, kind, rules.data.items, categories);
  if (!suggested) return null;
  return <button type="button" className="button secondary" onClick={() => onAccept(suggested.id)}>
    Use suggested category: {suggested.name}
  </button>;
}
