import type { Account, Category, Direction } from './contracts.ts';

export type TemplateDraft = {
  id: string; kind: Direction; amountPaise: string; notes: string;
  accountId: string; accountVersion: number; categoryId: string; categoryVersion: number;
};

export type TransactionTemplate = TemplateDraft & {
  title: string; accountName: string; categoryName: string; archived: boolean; version: number;
};

export function hasTemplateReferences(draft: TemplateDraft, accounts: readonly Account[], categories: readonly Category[]) {
  return accounts.some(account => account.id === draft.accountId && !account.archivedAt
      && account.currency === 'INR' && account.version === draft.accountVersion)
    && categories.some(category => category.id === draft.categoryId && !category.archivedAt
      && category.kind === draft.kind && category.version === draft.categoryVersion);
}
