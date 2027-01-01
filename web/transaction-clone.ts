import type { Account, Category, Direction, Transaction } from '../shared/contracts.ts';
import { MAX_PAISE } from '../shared/money.ts';

export type CloneDraft = {
  kind: Direction; accountId: string; accountName: string; categoryId: string; categoryName: string;
  amountPaise: string; notes: string; fixtureSource?: { id: string; version: number };
};

export function cloneTransactionDraft(item: Transaction & { syntheticCloneSource?: true }): CloneDraft | null {
  if ((item.kind !== 'income' && item.kind !== 'expense') || item.voidedAt !== null
      || !item.accountId || !item.categoryId || !item.categoryName || item.destinationId !== null
      || !/^[1-9][0-9]{0,15}$/.test(item.amountPaise) || BigInt(item.amountPaise) > MAX_PAISE) return null;

  return { kind: item.kind, accountId: item.accountId, accountName: item.accountName,
    categoryId: item.categoryId, categoryName: item.categoryName, amountPaise: item.amountPaise, notes: item.notes,
    ...(item.syntheticCloneSource === true ? { fixtureSource: { id: item.id, version: item.version } } : {}) };
}

export function hasCloneReferences(draft: CloneDraft, accounts: readonly Account[], categories: readonly Category[]) {
  return accounts.some(account => account.id === draft.accountId && account.name === draft.accountName
      && !account.archivedAt && account.currency === 'INR')
    && categories.some(category => category.id === draft.categoryId && category.name === draft.categoryName
      && category.kind === draft.kind && !category.archivedAt);
}
