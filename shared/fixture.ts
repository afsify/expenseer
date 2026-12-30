import type { AccountKind, Direction, TransactionKind } from './contracts.ts';

export const fixtureMonth = '2026-06';
export const fixtureAccounts: { key: string; name: string; kind: AccountKind; opening: string }[] = [
  { key: 'cash', name: 'Everyday cash', kind: 'cash', opening: '2000' },
  { key: 'savings', name: 'Salary savings', kind: 'savings', opening: '20000' },
  { key: 'card', name: 'Everyday card', kind: 'credit_card', opening: '0' },
];

type ExampleEntry = { kind: TransactionKind; account: string; amount: string; occurredAt: string; notes: string } & (
  { kind: Direction; category: string; destination?: never } |
  { kind: 'transfer'; destination: string; category?: never }
);
export const fixtureTransactions: ExampleEntry[] = [
  { kind: 'income', account: 'savings', amount: '30000', occurredAt: '2026-06-01T09:00:00+05:30', notes: 'June salary', category: 'Salary' },
  { kind: 'expense', account: 'cash', amount: '500', occurredAt: '2026-06-04T17:30:00+05:30', notes: 'Vegetables and staples', category: 'Groceries' },
  { kind: 'expense', account: 'card', amount: '5000', occurredAt: '2026-06-11T16:15:00+05:30', notes: 'A new desk chair', category: 'Shopping' },
  { kind: 'transfer', account: 'savings', amount: '3000', occurredAt: '2026-06-17T10:00:00+05:30', notes: 'Credit card repayment', destination: 'card' },
];