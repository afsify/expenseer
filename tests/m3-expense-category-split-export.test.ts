import assert from 'node:assert/strict';
import test from 'node:test';
import { formatSplitHistoryCsv } from '../server/m3/expense-category-split-export.ts';

test('split CSV writes one financial row with exact paise and escaped nested allocations', () => {
  const categoryName = '=HYPERLINK("fictional")';
  const allocations = [{ categoryId: 'fictional-category-1', categoryName, amountPaise: '701' },
    { categoryId: 'fictional-category-2', categoryName: 'Travel', amountPaise: '299' }];
  const csv = formatSplitHistoryCsv({ format: 'expenseer-split-history-v1', nextCursor: null, items: [{
    id: 'fictional-expense', kind: 'expense', accountId: 'fictional-account', accountName: 'Cash',
    destinationId: null, destinationName: null, categoryId: 'fictional-category-1', categoryName,
    amountPaise: '1000', occurredAt: '2026-06-17T06:30:00Z', voidedAt: null, version: 2,
    notes: '\t=one,"two"', reportingExcluded: true, allocations,
  }] });
  const [header, row, trailing] = csv.split('\r\n');
  assert.match(header, /^\uFEFFformat,id,kind,/);
  assert.equal(trailing, '');
  assert.equal(csv.match(/fictional-expense/g)?.length, 1);
  assert.ok(row.includes('"1000"'));
  assert.ok(row.includes('"\'=HYPERLINK(""fictional"")"'));
  assert.ok(row.includes('"\'\t=one,""two"""'));
  assert.ok(row.endsWith(',"true","' + JSON.stringify(allocations).replaceAll('"', '""') + '"'));
});
