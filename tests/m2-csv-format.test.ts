import assert from 'node:assert/strict';
import test from 'node:test';
import { previewCsv } from '../server/m2/csv-format.ts';

const mapping = { kind: 'Type', amount: 'Amount', occurredAt: 'When', account: 'Account',
  category: 'Category', destination: 'Destination', notes: 'Memo' };
const header = 'Type,Amount,When,Account,Category,Destination,Memo';
const timestamp = '2026-06-04T12:00:00+05:30';
const expense = `expense,12.05,${timestamp},Fictional cash,Groceries,,Fictional memo`;

test('reads BOM, CRLF, quoted delimiters, escaped quotes and quoted line breaks', () => {
  const result = previewCsv(`\uFEFF${header}\r\nexpense,12.05,${timestamp},"Fictional, cash",Groceries,,"One ""quote""\r\nnext line"\r\n`, mapping);
  assert.deepEqual(result, { ok: true, headers: header.split(','), rows: [{ record: 2, kind: 'expense', amountPaise: '1205',
    occurredAt: timestamp, account: 'Fictional, cash', category: 'Groceries', notes: 'One "quote"\r\nnext line' }] });
});

test('maps reordered headers explicitly and ignores an unmapped column', () => {
  const csv = `Memo,When,Other,Amount,Destination,Type,Category,Account\nFictional transfer,${timestamp},ignored,14.01,Fictional savings,transfer,,Fictional cash`;
  const result = previewCsv(csv, { ...mapping, amount: ' amount ' });
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.rows[0], { record: 2, kind: 'transfer', amountPaise: '1401', occurredAt: timestamp,
    account: 'Fictional cash', destination: 'Fictional savings', notes: 'Fictional transfer' });
});

test('rejects missing, blank and ambiguous normalized headers', () => {
  for (const bad of ['', header.replace(',Memo', ','), header.replace(',Memo', ', AMOUNT '), header.replace(',Memo', ',Ａｍｏｕｎｔ')]) {
    assert.deepEqual(previewCsv(bad, mapping), { ok: false, issues: [{ record: 1, code: 'header' }] });
  }
});

test('rejects unmapped required fields, nonexistent columns and reused mappings', () => {
  for (const bad of [{ ...mapping, kind: 'Absent' }, { ...mapping, notes: 'Amount' }, { account: 'Account' }]) {
    assert.deepEqual(previewCsv(`${header}\n${expense}`, bad), { ok: false, issues: [{ record: 1, code: 'mapping' }] });
  }
});

test('rejects malformed quote and newline sequences without returning rows', () => {
  for (const bad of ['"unclosed', 'un"quoted', '"quoted"after', 'bare\rCR']) {
    assert.deepEqual(previewCsv(`${header}\n${expense}\n${bad}`, mapping),
      { ok: false, issues: [{ record: 3, code: 'malformed_csv' }] });
  }
});

test('requires exactly the declared width, including trailing empty cells', () => {
  const short = expense.replace(',Fictional memo', '');
  assert.deepEqual(previewCsv(`${header}\n${expense}\n${short}\n${expense},extra`, mapping),
    { ok: false, issues: [{ record: 3, code: 'column_count' }, { record: 4, code: 'column_count' }] });
  assert.equal(previewCsv(`${header}\n${short},`, mapping).ok, true);
});

test('rejects nonpositive, nondecimal and out-of-range amounts', () => {
  for (const amount of ['0', '-12', '1e2', '12.001', '90000000000000.01']) {
    assert.deepEqual(previewCsv(`${header}\n${expense.replace('12.05', amount)}`, mapping),
      { ok: false, issues: [{ record: 2, code: 'amount' }] });
  }
  const exact = previewCsv(`${header}\n${expense.replace('12.05', '90000000000000.00')}`, mapping);
  assert.equal(exact.ok, true);
  if (exact.ok) assert.equal(exact.rows[0].amountPaise, '9000000000000000');
});

test('rejects impossible or offset-free dates and invalid kind or reference combinations', () => {
  const invalid = [
    [expense.replace(timestamp, '2026-02-30T12:00:00+05:30'), 'date'],
    [expense.replace(timestamp, '2026-06-04T12:00:00'), 'date'],
    [expense.replace('expense', 'refund'), 'kind'],
    [expense.replace('Fictional cash', ''), 'account'],
    [expense.replace('Groceries', ''), 'category'],
    [`transfer,12.05,${timestamp},Fictional cash,,FICTIONAL CASH,`, 'destination'],
    [`income,12.05,${timestamp},Fictional cash,Salary,Fictional savings,`, 'destination'],
  ];
  assert.deepEqual(previewCsv(`${header}\n${invalid.map(([row]) => row).join('\n')}`, mapping),
    { ok: false, issues: invalid.map(([, code], index) => ({ record: index + 2, code })) });
});

test('rejects header-only, overlong notes, and inputs above the preview limits', () => {
  assert.deepEqual(previewCsv(header, mapping), { ok: false, issues: [{ record: 2, code: 'missing_rows' }] });
  assert.deepEqual(previewCsv(`${header}\n${expense.replace('Fictional memo', 'x'.repeat(501))}`, mapping),
    { ok: false, issues: [{ record: 2, code: 'notes' }] });
  assert.deepEqual(previewCsv(`${header}\n${'x'.repeat(256 * 1024)}`, mapping), { ok: false, issues: [{ record: 1, code: 'limit' }] });
  assert.deepEqual(previewCsv([header, ...Array(501).fill(expense)].join('\n'), mapping),
    { ok: false, issues: [{ record: 502, code: 'limit' }] });
});
