import assert from 'node:assert/strict';
import test from 'node:test';
import type { Account, Category, Transaction } from '../shared/contracts.ts';
import { prepareCsvImport, previewImportDecisions } from '../server/m2/csv-plan.ts';

const id = (number: number) => 'aaaaaaaa-0000-4000-8000-' + String(number).padStart(12, '0');
const timestamp = '2026-06-04T12:00:00+05:30';
const mapping = { kind: 'Kind', amount: 'Amount', occurredAt: 'When', account: 'Account',
  category: 'Category', notes: 'Notes' };
const account: Account = { id: id(1), name: 'Cash', kind: 'cash', currency: 'INR', openingPaise: '0',
  balancePaise: '0', archivedAt: null, version: 1, hasHistory: false };
const category: Category = { id: id(2), name: 'Travel', kind: 'expense', archivedAt: null, version: 1 };
const references = Object.freeze({ accounts: Object.freeze([Object.freeze(account)]),
  categories: Object.freeze([Object.freeze(category)]) });
const entry: Transaction = { id: id(3), kind: 'expense', accountId: id(1), categoryId: id(2), destinationId: null,
  accountName: 'Cash', categoryName: 'Travel', destinationName: null, amountPaise: '1',
  occurredAt: '2026-06-04T06:30:00Z', notes: 'Fictional', voidedAt: null, version: 1 };
const ledger = Object.freeze([Object.freeze(entry), Object.freeze({ ...entry, id: id(4) })]);
const row = `expense,0.01,${timestamp},Cash,Travel,Fictional`;
const unique = row.replace('0.01', '90000000000000');
const csv = (...rows: string[]) => [Object.values(mapping).join(','), ...rows].join('\n');

function revision(text: string, transactions: readonly Readonly<Transaction>[] = ledger) {
  const preview = previewImportDecisions(text, mapping, references, transactions);
  assert.ok(preview.ok);
  return preview.revision;
}

test('keeps all unflagged rows with an empty decision list and preserves exact data', () => {
  const text = csv(unique, row);
  const result = prepareCsvImport({ revision: revision(text, []), decisions: [] }, text, mapping, references, []);
  assert.deepEqual(result, { ok: true, plan: { skippedRecords: [], selected: [
    { record: 2, input: { kind: 'expense', accountId: id(1), categoryId: id(2),
      amount: '90000000000000.00', occurredAt: timestamp, notes: 'Fictional' } },
    { record: 3, input: { kind: 'expense', accountId: id(1), categoryId: id(2),
      amount: '0.01', occurredAt: timestamp, notes: 'Fictional' } },
  ] } });
});

test('applies explicit keep and skip to flagged records, retaining source order in a frozen copy', () => {
  const text = csv(row, row, unique, row);
  const decisions = Object.freeze([
    Object.freeze({ record: 5, action: 'skip' }), Object.freeze({ record: 3, action: 'skip' }),
    Object.freeze({ record: 2, action: 'keep' }),
  ]);
  const submission = Object.freeze({ revision: revision(text), decisions });
  const result = prepareCsvImport(submission, text, mapping, references, ledger);
  assert.ok(result.ok);
  assert.deepEqual(result.plan.selected.map(({ record, input }) => [record, input.amount, input.occurredAt]),
    [[2, '0.01', timestamp], [4, '90000000000000.00', timestamp]]);
  assert.deepEqual(result.plan.skippedRecords, [3, 5]);
  assert.ok([result.plan, result.plan.selected, result.plan.selected[0], result.plan.selected[0].input,
    result.plan.skippedRecords].every(Object.isFrozen));
  assert.deepEqual(decisions.map(decision => decision.record), [5, 3, 2]);
});

test('fails closed on missing, repeated, conflicting, unexpected, or malformed decisions', () => {
  const text = csv(row, row, unique);
  const current = revision(text);
  const keep = { record: 2, action: 'keep' };
  const submit = (decisions: unknown) => prepareCsvImport({ revision: current, decisions }, text, mapping, references, ledger);
  assert.deepEqual(submit([keep]), { ok: false, stage: 'decisions', code: 'missing', records: [3] });
  for (const action of ['keep', 'skip']) {
    assert.deepEqual(submit([keep, { record: 2, action }]),
      { ok: false, stage: 'decisions', code: 'duplicate', records: [2] });
  }
  for (const record of [4, 99]) {
    assert.deepEqual(submit([keep, { record, action: 'skip' }]),
      { ok: false, stage: 'decisions', code: 'unexpected', records: [record] });
  }
  assert.deepEqual(submit([{ record: 2, action: 'merge' }]), { ok: false, stage: 'decisions', code: 'invalid' });
});

test('rejects stale decisions when an input or match evidence changes', () => {
  const text = csv(row, unique);
  const submission = { revision: revision(text), decisions: [{ record: 2, action: 'skip' }] };
  const stale = { ok: false, stage: 'decisions', code: 'stale' };
  assert.deepEqual(prepareCsvImport(submission, csv(row, unique.replace('Fictional', 'Edited')),
    mapping, references, ledger), stale);
  assert.deepEqual(prepareCsvImport(submission, csv(row.replace(timestamp, entry.occurredAt), unique),
    mapping, references, ledger), stale);
  assert.deepEqual(prepareCsvImport(submission, text, mapping, references, [entry]), stale);
});

test('produces the same review and plan for replay-equivalent input and evidence', () => {
  const text = csv(row, row, unique);
  const submission = { revision: revision(text), decisions: [{ record: 2, action: 'skip' }, { record: 3, action: 'keep' }] };
  const original = prepareCsvImport(submission, text, mapping, references, ledger);
  assert.ok(original.ok);
  assert.deepEqual(prepareCsvImport({ ...submission, decisions: [...submission.decisions].reverse() },
    text.replaceAll('\n', '\r\n'), mapping, references, [...ledger].reverse()), original);
});

test('passes through preview and snapshot failures before considering decisions', () => {
  assert.deepEqual(prepareCsvImport(null, csv(row.replace('0.01', '0.001')), mapping, references, ledger),
    { ok: false, stage: 'preview', issues: [{ record: 2, code: 'amount' }] });
  assert.deepEqual(prepareCsvImport(null, csv(row), mapping, references, [{ ...entry, amountPaise: '-1' }]),
    { ok: false, stage: 'transaction_snapshot', index: 0 });
});
