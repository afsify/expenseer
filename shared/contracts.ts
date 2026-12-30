export const accountKinds = ['cash', 'savings', 'current', 'credit_card'] as const;
export const directions = ['income', 'expense'] as const;
export const transactionKinds = [...directions, 'transfer'] as const;
export type AccountKind = typeof accountKinds[number];
export type Direction = typeof directions[number];
export type TransactionKind = typeof transactionKinds[number];
export type Account = {
  id: string; name: string; kind: AccountKind; currency: 'INR'; openingPaise: string;
  balancePaise: string; archivedAt: string | null; version: number; hasHistory: boolean;
};
export type Category = { id: string; name: string; kind: Direction; archivedAt: string | null; version: number };
export type Transaction = {
  id: string; kind: TransactionKind; accountId: string; destinationId: string | null;
  categoryId: string | null; accountName: string; destinationName: string | null;
  categoryName: string | null; amountPaise: string; occurredAt: string; notes: string;
  voidedAt: string | null; version: number;
};
export type TransactionInput = {
  kind: TransactionKind; accountId: string; amount: string; occurredAt: string;
  destinationId?: string; categoryId?: string; notes: string;
};
export type Page<T> = { items: T[]; nextCursor: string | null };
export type Dashboard = {
  month: string; assetsPaise: string; liabilitiesPaise: string; netBalancePaise: string;
  incomePaise: string; expensesPaise: string; netFlowPaise: string;
  accounts: Account[]; recent: Transaction[];
};
export type Identity = {
  name: string; workspaceName: string | null; plan: 'free' | null; currency: 'INR'; locale: 'en-IN';
  timeZone: 'Asia/Kolkata'; showArchivedAccounts: boolean; csrfToken: string; isAdmin: boolean;
};
export type ApiError = { error: { code: string; message: string; fields?: Record<string, string[]> } };