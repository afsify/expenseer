import type { TransactionKind } from './contracts.ts';

export type HistoryFilterForm = {
  accountId?: string; categoryId?: string; kind?: TransactionKind;
  search?: string; includeVoided?: boolean; from?: string; to?: string;
};
export type SavedHistoryFilter = { id: string; name: string; version: number };

export function dayStart(date: string, nextDay = false) {
  const day = new Date(date + 'T00:00:00Z');
  if (nextDay) day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10) + 'T00:00:00+05:30';
}

export function historyFilterParams(filters: HistoryFilterForm) {
  const params = new URLSearchParams();
  for (const key of ['accountId', 'categoryId', 'kind', 'search'] as const) {
    const value = filters[key]?.trim();
    if (value) params.set(key, value);
  }
  if (filters.includeVoided) params.set('includeVoided', 'true');
  if (filters.from) params.set('from', dayStart(filters.from));
  if (filters.to) params.set('to', dayStart(filters.to, true));
  return params;
}
