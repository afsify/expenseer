import type { Account, Dashboard, Transaction } from '../shared/contracts.ts';
import { fixtureAccounts, fixtureMonth, fixtureTransactions } from '../shared/fixture.ts';
import { parseRupees } from '../shared/money.ts';

const totals = new Map(fixtureAccounts.map(account => [account.key, parseRupees(account.opening)]));
let income = 0n;
let expenses = 0n;
const sample: Transaction[] = fixtureTransactions.map((entry, position) => {
  const amount = parseRupees(entry.amount);
  totals.set(entry.account, totals.get(entry.account)! + (entry.kind === 'income' ? amount : -amount));
  if (entry.kind === 'income') income += amount;
  if (entry.kind === 'expense') expenses += amount;
  if (entry.destination) totals.set(entry.destination, totals.get(entry.destination)! + amount);
  return {
    id: 'sample-' + position, kind: entry.kind, accountId: entry.account, accountName: fixtureAccounts.find(account => account.key === entry.account)!.name,
    destinationId: entry.destination ?? null, destinationName: fixtureAccounts.find(account => account.key === entry.destination)?.name ?? null,
    categoryId: entry.category ?? null, categoryName: entry.category ?? null, amountPaise: amount.toString(),
    occurredAt: entry.occurredAt, notes: entry.notes, version: 1, voidedAt: null,
  };
});
const accounts: Account[] = fixtureAccounts.map(account => ({
  id: account.key, name: account.name, kind: account.kind, currency: 'INR',
  openingPaise: parseRupees(account.opening).toString(), balancePaise: totals.get(account.key)!.toString(),
  version: 1, hasHistory: true, archivedAt: null,
}));
const assets = [...totals.values()].filter(value => value > 0n).reduce((sum, value) => sum + value, 0n);
const liabilities = [...totals.values()].filter(value => value < 0n).reduce((sum, value) => sum - value, 0n);
export const demo: Dashboard = {
  month: fixtureMonth, assetsPaise: assets.toString(), liabilitiesPaise: liabilities.toString(), netBalancePaise: (assets - liabilities).toString(),
  incomePaise: income.toString(), expensesPaise: expenses.toString(), netFlowPaise: (income - expenses).toString(),
  accounts, recent: sample.reverse(),
};